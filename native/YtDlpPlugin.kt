package com.videodownloader.pro

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ContentUris
import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Size
import android.webkit.MimeTypeMap
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import androidx.core.content.ContextCompat
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.lang.reflect.InvocationTargetException
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Puente entre la interfaz web y yt-dlp (librería youtubedl-android).
 * La interfaz consulta el avance con getProgress() (polling), así no depende de eventos.
 */
@CapacitorPlugin(
    name = "YtDlp",
    permissions = [
        Permission(
            strings = [Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.READ_MEDIA_AUDIO],
            alias = "media33"
        ),
        Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "mediaLegacy")
    ]
)
class YtDlpPlugin : Plugin() {

    private class DlState {
        @Volatile var progress: Float = 0f
        @Volatile var eta: Long = 0L
        @Volatile var lastLine: String = ""

        /** La descarga ya terminó, bien o mal. */
        @Volatile var over: Boolean = false
        val logs: MutableList<String> = Collections.synchronizedList(ArrayList<String>())

        fun log(s: String) {
            if (logs.size < 3000) logs.add(s)
        }

        fun onLine(p: Float, e: Long, line: String?) {
            if (p >= 0f) progress = p
            eta = e
            if (!line.isNullOrBlank()) {
                lastLine = line
                val isProgress = line.contains("[download]") && line.contains("%")
                if (!isProgress) log(line.trim())
            }
        }
    }

    /** Lo que se pide para cada video. */
    private class Job(
        val id: String,
        val url: String,
        val format: String,
        val maxHeight: Int,
        /** Posición dentro de la lista, para los videos que no tienen enlace propio (0 = no aplica). */
        val pick: Int,
        /** Carpeta de destino dentro de Descargas/VideoDownloaderPro. */
        val folder: String,
        /** Agrega una subcarpeta con el nombre del canal o autor. */
        val byChannel: Boolean,
        /** Texto antes del título, por ejemplo «03 - ». */
        val prefix: String,
        /** Pausa previa en milisegundos, para no saturar al sitio en listas largas. */
        val wait: Int,
        val noteTitle: String,
        val noteText: String,
        /** Tramo de la barra de la notificación que le toca a este video (en una lista, una parte del total). */
        val noteFrom: Double,
        val noteSpan: Double
    )

    /**
     * Estado de las descargas. Vive fuera de la pantalla: si se cierra la app, la descarga en
     * curso sigue y al volver a abrirla se puede retomar.
     */
    private object Jobs {
        val executor: ExecutorService = Executors.newCachedThreadPool()
        val active = AtomicInteger(0)
        val states = ConcurrentHashMap<String, DlState>()
        val cancelled: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())

        /** Hay más videos en espera: el servicio no se detiene entre uno y otro. */
        @Volatile var queueHeld = false

        /** Última actualización del motor causada por una falla. */
        @Volatile var lastAutoUpdate = 0L
    }

    private val initLock = Any()

    @Volatile
    private var initialized = false

    /** La pantalla se cerró: ya no hay a quién entregarle los resultados. */
    @Volatile
    private var closed = false

    private val app: Context
        get() = context.applicationContext

    override fun handleOnDestroy() {
        closed = true
        Jobs.queueHeld = false
        stopIfIdle()
        super.handleOnDestroy()
    }

    // ------------------------------------------------------------------ motor

    private fun ensureReady() {
        if (initialized) return
        synchronized(initLock) {
            if (initialized) return
            val app = context.applicationContext
            YoutubeDL.getInstance().init(app)
            FFmpeg.getInstance().init(app)
            initialized = true
        }
    }

    @PluginMethod
    fun prepare(call: PluginCall) {
        Jobs.executor.execute {
            try {
                ensureReady()
                call.resolve(JSObject().put("ready", true))
            } catch (e: Exception) {
                call.reject("No se pudo iniciar el motor: " + shortMsg(e))
            }
        }
    }

    @PluginMethod
    fun updateEngine(call: PluginCall) {
        Jobs.executor.execute {
            try {
                ensureReady()
                call.resolve(JSObject().put("status", doUpdate()))
            } catch (e: Exception) {
                call.reject("No se pudo actualizar: " + shortMsg(e))
            }
        }
    }

    /**
     * Actualiza yt-dlp. Se usa reflexión para tolerar cambios de firma entre versiones
     * de la librería (con o sin parámetro de canal).
     */
    private fun doUpdate(): String {
        val yd = YoutubeDL.getInstance()
        val app = context.applicationContext
        var last: Throwable? = null
        val candidates = yd.javaClass.methods
            .filter { it.name == "updateYoutubeDL" && !it.isSynthetic }
            .sortedByDescending { it.parameterTypes.size }
        for (m in candidates) {
            try {
                val types = m.parameterTypes
                val result: Any? = when (types.size) {
                    1 -> m.invoke(yd, app)
                    2 -> {
                        val channel = findStable(types[1])
                            ?: throw IllegalStateException("canal de actualización desconocido")
                        m.invoke(yd, app, channel)
                    }
                    else -> throw IllegalStateException("firma inesperada")
                }
                return result?.toString() ?: "OK"
            } catch (t: Throwable) {
                last = if (t is InvocationTargetException) (t.targetException ?: t) else t
            }
        }
        throw Exception(last?.message ?: "no se encontró el método de actualización")
    }

    private fun findStable(cls: Class<*>): Any? {
        val names = listOf("STABLE", "_STABLE")
        for (n in names) {
            try {
                return cls.getField(n).get(null)
            } catch (e: Exception) { /* siguiente intento */ }
        }
        try {
            val comp = cls.getField("Companion").get(null)
            if (comp != null) {
                for (n in names) {
                    try {
                        return comp.javaClass.getMethod("get$n").invoke(comp)
                    } catch (e: Exception) { /* siguiente intento */ }
                }
            }
        } catch (e: Exception) { /* siguiente intento */ }
        try {
            val nested = cls.declaredClasses.firstOrNull { names.contains(it.simpleName.uppercase()) }
            if (nested != null) return nested.getField("INSTANCE").get(null)
        } catch (e: Exception) { /* siguiente intento */ }
        try {
            val constants = cls.enumConstants
            if (constants != null) {
                return constants.firstOrNull { it.toString().uppercase().contains("STABLE") }
            }
        } catch (e: Exception) { /* sin resultado */ }
        return null
    }

    // ---------------------------------------------------------------- listas

    /** Lee los videos de una lista sin descargarlos. Si el enlace es de un solo video, «list» es falso. */
    @PluginMethod
    fun listInfo(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("Falta el enlace")
            return
        }
        val id = call.getString("id") ?: ("list_" + System.nanoTime())
        Jobs.cancelled.remove(id)
        Jobs.executor.execute {
            try {
                ensureReady()
                val json = retrying(id, {}) { readList(url, id) }
                call.resolve(compactList(JSONObject(json)))
            } catch (e: Exception) {
                if (Jobs.cancelled.contains(id)) call.resolve(JSObject().put("cancelled", true))
                else call.reject(shortMsg(e))
            } finally {
                Jobs.cancelled.remove(id)
            }
        }
    }

    private fun readList(url: String, id: String): String {
        val r = YoutubeDLRequest(url)
        r.addOption("--dump-single-json")
        r.addOption("--flat-playlist")
        r.addOption("--yes-playlist")
        r.addOption("--playlist-end", LIST_MAX.toString())
        r.addOption("--no-warnings")
        r.addOption("--socket-timeout", "30")
        val out = YoutubeDL.getInstance().execute(r, id) { _, _, _ -> }.out
        return out.lineSequence().firstOrNull { it.startsWith("{") }
            ?: throw IOException("No se pudo leer la lista")
    }

    /** Se queda solo con lo que la interfaz necesita; yt-dlp entrega varios megas en listas largas. */
    private fun compactList(o: JSONObject): JSObject {
        val raw = o.optJSONArray("entries")
            ?: return JSObject().put("list", false).put("title", text(o, "title"))
        val entries = JSArray()
        for (i in 0 until raw.length()) {
            val e = raw.optJSONObject(i) ?: continue
            // Solo las entradas «url» apuntan a la página del video; en las demás es un enlace directo que caduca.
            val link = text(e, "url")
            val own = text(e, "_type").startsWith("url") && link.startsWith("http")
            val title = text(e, "title")
            val live = text(e, "live_status")
            val block = when {
                title == "[Private video]" -> "private"
                title == "[Deleted video]" -> "deleted"
                text(e, "availability").let { it == "subscriber_only" || it == "premium_only" } -> "members"
                live == "is_upcoming" -> "upcoming"
                live == "is_live" -> "live"
                else -> ""
            }
            entries.put(
                JSObject()
                    .put("n", i + 1)
                    .put("id", text(e, "id"))
                    .put("url", if (own) link else "")
                    .put("title", title)
                    .put("duration", e.optLong("duration", 0L))
                    .put("block", block)
            )
        }
        return JSObject()
            .put("list", true)
            .put("title", text(o, "title"))
            .put("by", text(o, "channel").ifBlank { text(o, "uploader") })
            .put("entries", entries)
            .put("cut", raw.length() >= LIST_MAX)
    }

    /** Texto de un campo JSON; vacío si falta o es null (optString devolvería la palabra «null»). */
    private fun text(o: JSONObject, key: String): String = if (o.isNull(key)) "" else o.optString(key)

    // -------------------------------------------------------------- descargas

    /** Mantiene vivo el servicio mientras haya videos en espera, y avisa cuando la cola termina. */
    @PluginMethod
    fun setQueueActive(call: PluginCall) {
        if (call.getBoolean("active") == true) {
            Jobs.queueHeld = true
            DownloadService.start(app)
        } else {
            Jobs.queueHeld = false
            stopIfIdle()
            val title = call.getString("doneTitle") ?: ""
            if (title.isNotBlank()) DownloadService.finished(app, title, call.getString("doneText") ?: "")
        }
        call.resolve()
    }

    private fun stopIfIdle() {
        if (Jobs.active.get() <= 0 && !Jobs.queueHeld) DownloadService.stop(app)
    }

    /** Al abrir la app: qué descargas siguen en curso y cuáles terminaron mientras estaba cerrada. */
    @PluginMethod
    fun recover(call: PluginCall) {
        val prefs = app.getSharedPreferences(RECOVER, Context.MODE_PRIVATE)
        val done = JSObject()
        for ((id, value) in prefs.all) {
            try {
                done.put(id, JSObject(value as String))
            } catch (e: Exception) { /* registro dañado: se ignora */ }
        }
        prefs.edit().clear().apply()
        val running = JSArray()
        for ((id, st) in Jobs.states) if (!st.over) running.put(id)
        call.resolve(JSObject().put("done", done).put("running", running))
    }

    @PluginMethod
    fun download(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("Falta el enlace")
            return
        }
        val job = Job(
            id = call.getString("id") ?: System.currentTimeMillis().toString(),
            url = url,
            format = call.getString("format") ?: "mp4",
            maxHeight = call.getInt("maxHeight") ?: 0,
            pick = call.getInt("pick") ?: 0,
            folder = call.getString("folder") ?: "",
            byChannel = call.getBoolean("byChannel") == true,
            prefix = call.getString("prefix") ?: "",
            wait = call.getInt("wait") ?: 0,
            noteTitle = call.getString("noteTitle") ?: "",
            noteText = call.getString("noteText") ?: "",
            noteFrom = call.getDouble("noteFrom") ?: 0.0,
            noteSpan = call.getDouble("noteSpan") ?: 100.0
        )

        // La interfaz ya recibió lo de las anteriores.
        Jobs.states.values.removeAll { it.over }
        val state = DlState()
        Jobs.states[job.id] = state
        Jobs.cancelled.remove(job.id)

        Jobs.active.incrementAndGet()
        DownloadService.start(app)
        DownloadService.update(app, job.noteTitle, job.noteText, -1)
        Jobs.executor.execute {
            try {
                runDownload(call, job, state)
            } finally {
                state.over = true
                Jobs.active.decrementAndGet()
                stopIfIdle()
            }
        }
    }

    private fun runDownload(call: PluginCall, job: Job, state: DlState) {
        val base = app.getExternalFilesDir(null) ?: app.cacheDir
        val tmp = File(base, "tmp/${job.id}")
        try {
            tmp.deleteRecursively()
            tmp.mkdirs()
            pause(job)
            ensureReady()

            retrying(job.id, { state.log(it) }) {
                state.progress = 0f
                runYtDlp(buildRequest(job, tmp), job, state)
            }

            val saved = saveOutputs(tmp, job.folder, state)
            if (saved.isEmpty()) throw IOException("No se generó ningún archivo")
            state.progress = 100f

            val files = JSArray()
            val items = JSArray()
            saved.forEach {
                files.put(it.getString("path"))
                items.put(it)
            }
            val result = JSObject().put("files", files).put("items", items)
            if (closed) {
                app.getSharedPreferences(RECOVER, Context.MODE_PRIVATE)
                    .edit().putString(job.id, result.toString()).commit()
            } else {
                call.resolve(result)
            }
        } catch (e: Exception) {
            if (Jobs.cancelled.contains(job.id)) {
                call.resolve(JSObject().put("cancelled", true))
            } else {
                call.reject(shortMsg(e))
            }
        } finally {
            tmp.deleteRecursively()
            Jobs.cancelled.remove(job.id)
        }
    }

    private fun pause(job: Job) {
        val end = System.currentTimeMillis() + job.wait
        while (System.currentTimeMillis() < end) {
            if (Jobs.cancelled.contains(job.id)) throw IOException("Cancelada")
            Thread.sleep(200)
        }
    }

    /**
     * Ejecuta yt-dlp y, si falla, lo intenta una vez más. Antes actualiza el motor, pero no en cada
     * video: en una lista larga serían decenas de actualizaciones seguidas.
     */
    private fun <T> retrying(id: String, log: (String) -> Unit, run: () -> T): T {
        try {
            return run()
        } catch (e: Exception) {
            val msg = shortMsg(e)
            if (Jobs.cancelled.contains(id) || FINAL_ERROR.containsMatchIn(msg)) throw e
            log("⚠️ Falló: $msg")
            if (System.currentTimeMillis() - Jobs.lastAutoUpdate > AUTO_UPDATE_GAP) {
                log("🔄 Actualizando el motor y reintentando…")
                try {
                    doUpdate()
                    Jobs.lastAutoUpdate = System.currentTimeMillis()
                } catch (u: Exception) {
                    log("No se pudo actualizar el motor: " + shortMsg(u))
                }
            } else {
                log("🔄 Reintentando…")
            }
            if (Jobs.cancelled.contains(id)) throw e
            return run()
        }
    }

    private fun runYtDlp(request: YoutubeDLRequest, job: Job, state: DlState) {
        var shown = 0L
        var peak = 0f // el audio se baja después del video y su avance vuelve a empezar de cero
        YoutubeDL.getInstance().execute(request, job.id) { progress, eta, line ->
            state.onLine(progress, eta, line)
            peak = maxOf(peak, state.progress)
            val now = System.currentTimeMillis()
            if (now - shown > 1500) {
                shown = now
                val total = job.noteFrom + job.noteSpan * peak / 100
                DownloadService.update(app, job.noteTitle, job.noteText, total.toInt())
            }
        }
    }

    private fun buildRequest(job: Job, dir: File): YoutubeDLRequest {
        val r = YoutubeDLRequest(job.url)
        if (job.pick > 0) {
            r.addOption("--yes-playlist")
            r.addOption("--playlist-items", job.pick.toString())
        } else {
            // Filtro anti-mixes: solo baja el video del enlace.
            r.addOption("--no-playlist")
        }
        val channel = if (job.byChannel) "%(channel,uploader,creator|Otros)s/" else ""
        val prefix = job.prefix.replace("%", "%%").replace("/", "")
        r.addOption("-o", dir.absolutePath + "/" + channel + prefix + "%(title).120B.%(ext)s")
        r.addOption("--newline")
        r.addOption("--no-mtime")
        // Modo tanque: muchos reintentos si el internet parpadea.
        r.addOption("--retries", "50")
        r.addOption("--fragment-retries", "50")
        r.addOption("--socket-timeout", "30")
        r.addOption("--concurrent-fragments", "4")

        if (job.format == "mp3") {
            r.addOption("-f", "bestaudio/best")
            r.addOption("-x")
            r.addOption("--audio-format", "mp3")
            r.addOption("--audio-quality", "0")
        } else {
            val h = if (job.maxHeight > 0) "[height<=${job.maxHeight}]" else ""
            r.addOption("-f", "bv*$h[vcodec^=avc1]+ba[ext=m4a]/b$h[ext=mp4]/bv*$h+ba/b$h/b")
            r.addOption("--merge-output-format", "mp4")
        }
        return r
    }

    @PluginMethod
    fun getProgress(call: PluginCall) {
        val id = call.getString("id") ?: ""
        val since = call.getInt("since") ?: 0
        val out = JSObject()
        val s = Jobs.states[id]
        if (s == null) {
            out.put("over", true)
            out.put("progress", 0)
            out.put("eta", 0)
            out.put("line", "")
            out.put("logs", JSArray())
            out.put("logCount", since)
            call.resolve(out)
            return
        }
        val arr = JSArray()
        var count = 0
        synchronized(s.logs) {
            count = s.logs.size
            for (i in since until count) arr.put(s.logs[i])
        }
        out.put("over", s.over)
        out.put("progress", s.progress.toDouble())
        out.put("eta", s.eta)
        out.put("line", s.lastLine)
        out.put("logs", arr)
        out.put("logCount", count)
        call.resolve(out)
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        val id = call.getString("id")
        if (id.isNullOrBlank()) {
            call.reject("Falta el id")
            return
        }
        Jobs.cancelled.add(id)
        try {
            YoutubeDL.getInstance().destroyProcessById(id)
        } catch (e: Exception) {
            // si ya había terminado no pasa nada
        }
        call.resolve()
    }

    /** Abre el navegador de un sitio (pantalla nativa con botón flotante de descarga). */
    @PluginMethod
    fun openBrowser(call: PluginCall) {
        try {
            val intent = Intent(activity, BrowserActivity::class.java)
            intent.putExtra("site", call.getString("site") ?: "youtube")
            activity.startActivity(intent)
            call.resolve()
        } catch (e: Exception) {
            call.reject("No se pudo abrir el navegador: " + shortMsg(e))
        }
    }

    /** Entrega (y vacía) los videos agregados desde el navegador, con el formato y calidad elegidos. */
    @PluginMethod
    fun takePending(call: PluginCall) {
        val arr = JSArray()
        synchronized(SharedStore.pending) {
            SharedStore.pending.forEach { raw ->
                try {
                    arr.put(JSObject(raw))
                } catch (e: Exception) {
                    arr.put(JSObject().put("url", raw))
                }
            }
            SharedStore.pending.clear()
        }
        call.resolve(JSObject().put("items", arr))
    }

    @PluginMethod
    fun getSharedText(call: PluginCall) {
        val t = SharedStore.text
        SharedStore.text = null
        call.resolve(JSObject().put("text", t ?: ""))
    }

    // ------------------------------------------------------------ biblioteca

    private fun mediaPermissionAlias(): String =
        if (Build.VERSION.SDK_INT >= 33) "media33" else "mediaLegacy"

    private fun hasMediaPermission(): Boolean {
        val perms = if (Build.VERSION.SDK_INT >= 33) {
            arrayOf(Manifest.permission.READ_MEDIA_VIDEO, Manifest.permission.READ_MEDIA_AUDIO)
        } else {
            arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        return perms.all {
            ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED
        }
    }

    @PluginMethod
    fun mediaAccess(call: PluginCall) {
        call.resolve(JSObject().put("granted", hasMediaPermission()))
    }

    @PluginMethod
    fun requestMediaAccess(call: PluginCall) {
        if (hasMediaPermission()) {
            call.resolve(JSObject().put("granted", true))
        } else {
            requestPermissionForAliases(arrayOf(mediaPermissionAlias()), call, "mediaPermsResult")
        }
    }

    @PermissionCallback
    fun mediaPermsResult(call: PluginCall) {
        call.resolve(JSObject().put("granted", hasMediaPermission()))
    }

    /** Lista todos los videos y audios del teléfono, de cualquier carpeta. */
    @PluginMethod
    fun listMedia(call: PluginCall) {
        if (!hasMediaPermission()) {
            call.resolve(JSObject().put("granted", false))
            return
        }
        Jobs.executor.execute {
            try {
                val videos = queryMedia(true)
                val audios = queryMedia(false)
                call.resolve(
                    JSObject().put("granted", true).put("videos", videos).put("audios", audios)
                )
            } catch (e: Exception) {
                call.reject("No se pudo leer la biblioteca: " + shortMsg(e))
            }
        }
    }

    private fun queryMedia(video: Boolean): JSArray {
        val out = JSArray()
        val collection = if (video) {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
        }
        val cols = arrayListOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.TITLE,
            MediaStore.MediaColumns.DURATION,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.RELATIVE_PATH,
            MediaStore.MediaColumns.BUCKET_DISPLAY_NAME
        )
        if (!video) cols.add(MediaStore.Audio.Media.ARTIST)
        val selection = if (video) null else
            MediaStore.Audio.Media.IS_RINGTONE + "=0 AND " +
                MediaStore.Audio.Media.IS_NOTIFICATION + "=0 AND " +
                MediaStore.Audio.Media.IS_ALARM + "=0"

        context.contentResolver.query(
            collection, cols.toTypedArray(), selection, null,
            MediaStore.MediaColumns.DATE_ADDED + " DESC"
        )?.use { c ->
            val iId = c.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
            val iName = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
            val iTitle = c.getColumnIndexOrThrow(MediaStore.MediaColumns.TITLE)
            val iDur = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DURATION)
            val iSize = c.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
            val iDate = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)
            val iMime = c.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE)
            val iRel = c.getColumnIndexOrThrow(MediaStore.MediaColumns.RELATIVE_PATH)
            val iBucket = c.getColumnIndexOrThrow(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME)
            val iArtist = if (video) -1 else c.getColumnIndexOrThrow(MediaStore.Audio.Media.ARTIST)

            var n = 0
            while (c.moveToNext() && n < 8000) {
                val id = c.getLong(iId)
                val name = c.getString(iName) ?: ""
                val title = (c.getString(iTitle) ?: "").ifBlank { name.substringBeforeLast('.') }
                val rel = c.getString(iRel) ?: ""
                val bucket = c.getString(iBucket) ?: ""
                val folder = bucket.ifBlank { rel.trimEnd('/').substringAfterLast('/') }.ifBlank { "Otros" }
                val artist = if (iArtist >= 0) (c.getString(iArtist) ?: "") else ""
                out.put(
                    JSObject()
                        .put("id", id)
                        .put("uri", ContentUris.withAppendedId(collection, id).toString())
                        .put("title", title)
                        .put("name", name)
                        .put("duration", c.getLong(iDur))
                        .put("size", c.getLong(iSize))
                        .put("date", c.getLong(iDate))
                        .put("mime", c.getString(iMime) ?: "")
                        .put("folder", folder)
                        .put("path", rel)
                        .put("artist", artist)
                )
                n++
            }
        }
        return out
    }

    /** Miniatura de un video como JPEG en base64. */
    @PluginMethod
    fun getThumbnail(call: PluginCall) {
        val uriStr = call.getString("uri")
        if (uriStr.isNullOrBlank()) {
            call.resolve(JSObject())
            return
        }
        Jobs.executor.execute {
            try {
                val bmp = context.contentResolver.loadThumbnail(Uri.parse(uriStr), Size(240, 135), null)
                val bos = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.JPEG, 70, bos)
                call.resolve(JSObject().put("data", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP)))
            } catch (e: Exception) {
                call.resolve(JSObject())
            }
        }
    }

    /** Abre el reproductor con una lista de archivos. */
    @PluginMethod
    fun playMedia(call: PluginCall) {
        val arr = call.getArray("items")
        if (arr == null || arr.length() == 0) {
            call.reject("No hay archivos para reproducir")
            return
        }
        val uris = ArrayList<String>()
        val titles = ArrayList<String>()
        val artists = ArrayList<String>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val u = o.optString("uri")
            if (u.isNullOrBlank()) continue
            uris.add(u)
            titles.add(o.optString("title"))
            artists.add(o.optString("artist"))
        }
        if (uris.isEmpty()) {
            call.reject("No hay archivos para reproducir")
            return
        }
        SharedStore.queueUris = uris
        SharedStore.queueTitles = titles
        SharedStore.queueArtists = artists
        try {
            val intent = Intent(activity, PlayerActivity::class.java)
            intent.putExtra("kind", call.getString("kind") ?: "video")
            intent.putExtra("index", (call.getInt("index") ?: 0).coerceIn(0, uris.size - 1))
            activity.startActivity(intent)
            call.resolve()
        } catch (e: Exception) {
            call.reject("No se pudo abrir el reproductor: " + shortMsg(e))
        }
    }

    // ------------------------------------------- abrir / eliminar archivos

    private fun exists(uri: Uri): Boolean {
        return try {
            context.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns._ID), null, null, null)
                ?.use { it.count > 0 } ?: false
        } catch (e: Exception) {
            false
        }
    }

    /** Abre el archivo con el selector de apps de Android (reproductores instalados). */
    @PluginMethod
    fun openFile(call: PluginCall) {
        val uriStr = call.getString("uri")
        if (uriStr.isNullOrBlank()) {
            call.reject("Falta el archivo")
            return
        }
        val uri = Uri.parse(uriStr)
        if (!exists(uri)) {
            call.reject("El archivo ya no existe en el teléfono")
            return
        }
        val mime = call.getString("mime") ?: "video/*"
        val view = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime)
            clipData = ClipData.newRawUri("", uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            val chooser = Intent.createChooser(view, "Abrir con")
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            activity.startActivity(chooser)
            call.resolve()
        } catch (e: ActivityNotFoundException) {
            call.reject("No hay una app instalada para abrir este archivo")
        } catch (e: Exception) {
            call.reject("No se pudo abrir: " + shortMsg(e))
        }
    }

    @PluginMethod
    fun deleteFile(call: PluginCall) {
        val uriStr = call.getString("uri")
        if (uriStr.isNullOrBlank()) {
            call.reject("Falta el archivo")
            return
        }
        try {
            val rows = context.contentResolver.delete(Uri.parse(uriStr), null, null)
            call.resolve(JSObject().put("deleted", rows > 0))
        } catch (e: SecurityException) {
            call.reject("Android no deja que la app borre este archivo. Bórralo desde la app Archivos.")
        } catch (e: Exception) {
            call.reject("No se pudo eliminar: " + shortMsg(e))
        }
    }

    // ------------------------------------------------- guardado en Descargas

    private val allowedExt = setOf("mp4", "mkv", "webm", "mov", "mp3", "m4a", "aac", "opus", "ogg", "flac", "wav")

    private fun saveOutputs(dir: File, folder: String, state: DlState): List<JSObject> {
        val result = ArrayList<JSObject>()
        val files = dir.walkTopDown()
            .filter { it.isFile && allowedExt.contains(it.extension.lowercase()) }
            .toList()
        for (f in files) {
            // Las subcarpetas que haya creado yt-dlp (por canal) se conservan.
            val sub = f.parentFile?.relativeTo(dir)?.path ?: ""
            val saved = saveToDownloads(f, safeFolder("$folder/$sub"))
            state.log("💾 Guardado: " + saved.getString("path"))
            result.add(saved)
        }
        return result
    }

    /** Limpia cada tramo de la ruta para que Android lo acepte como nombre de carpeta. */
    private fun safeFolder(path: String): String =
        path.split('/')
            .map { part ->
                val name = part.replace(Regex("[\\\\:*?\"<>|\\u0000-\\u001f\\u007f]"), " ")
                    .replace(Regex("\\s+"), " ")
                    .trim(' ', '.')
                    .take(80)
                    .trimEnd(' ', '.')
                if (name.isNotEmpty() && name.last().isHighSurrogate()) name.dropLast(1) else name
            }
            .filter { it.isNotEmpty() }
            .joinToString("/")

    /** Copia el archivo a Descargas/VideoDownloaderPro/<carpeta> usando MediaStore (sin permisos extra, Android 10+). */
    private fun saveToDownloads(file: File, folder: String): JSObject {
        val mime = MimeTypeMap.getSingleton()
            .getMimeTypeFromExtension(file.extension.lowercase()) ?: "application/octet-stream"
        val place = if (folder.isEmpty()) "VideoDownloaderPro" else "VideoDownloaderPro/$folder"
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + place)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("No se pudo crear el archivo en Descargas")
        try {
            resolver.openOutputStream(uri)?.use { out ->
                file.inputStream().use { input -> input.copyTo(out) }
            } ?: throw IOException("No se pudo escribir en Descargas")
            val done = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            resolver.update(uri, done, null, null)
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            throw e
        }
        val name = savedName(uri) ?: file.name
        return JSObject()
            .put("uri", uri.toString())
            .put("path", "Descargas/$place/$name")
            .put("name", name)
            .put("mime", mime)
    }

    /** Nombre con el que quedó: Android agrega «(1)» si ya había un archivo igual. */
    private fun savedName(uri: Uri): String? =
        try {
            context.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst()) it.getString(0) else null }
        } catch (e: Exception) {
            null
        }

    private fun shortMsg(e: Throwable): String {
        val m = e.message ?: e.javaClass.simpleName
        val lines = m.lines().map { it.trim() }.filter { it.isNotEmpty() }
        val err = lines.lastOrNull { it.startsWith("ERROR") } ?: lines.lastOrNull() ?: m
        return err.take(300)
    }

    private companion object {
        /** Tope de videos que se leen de una lista. */
        const val LIST_MAX = 2000

        /** Tiempo mínimo entre dos actualizaciones del motor causadas por fallas. */
        const val AUTO_UPDATE_GAP = 6 * 60 * 60 * 1000L

        /** Resultados que nadie recibió porque la app estaba cerrada. */
        const val RECOVER = "vdp_recover"

        /** Fallas que no se arreglan reintentando ni actualizando el motor. */
        val FINAL_ERROR = Regex(
            "private video|members[- ]only|join this channel|confirm your age|" +
                "removed by the uploader|account associated with this video|in your country|" +
                "does not exist|unviewable|unsupported url|not a valid url|no space left",
            RegexOption.IGNORE_CASE
        )
    }
}
