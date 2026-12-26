package com.videodownloader.pro

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager

/**
 * Servicio en primer plano: mantiene vivo el proceso (y la CPU/WiFi despiertos)
 * mientras haya descargas, aunque el usuario salga de la app.
 */
class DownloadService : Service() {
    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val n = progressNotification(this)
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIF_ID, n)
            }
        } catch (_: Exception) {
            // Se agotó el tiempo diario en segundo plano: la descarga sigue mientras la app esté abierta.
            stopSelf()
            return START_NOT_STICKY
        }
        running = true
        acquireLocks()
        return START_NOT_STICKY
    }

    /** Android 15 da 6 horas al día en segundo plano a este tipo de servicio; si no se detiene, cierra la app. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }

    private fun acquireLocks() {
        try {
            if (wake == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vdp:download").apply {
                    setReferenceCounted(false)
                    acquire(6 * 60 * 60 * 1000L)
                }
            }
            if (wifi == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                @Suppress("DEPRECATION")
                wifi = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "vdp:download").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } catch (_: Exception) {
        }
    }

    override fun onDestroy() {
        running = false
        try { wake?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        try { wifi?.takeIf { it.isHeld }?.release() } catch (_: Exception) {}
        wake = null
        wifi = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "vdp_downloads"
        private const val CHANNEL_DONE = "vdp_done"
        private const val NOTIF_ID = 4711
        private const val NOTIF_DONE_ID = 4712

        @Volatile private var running = false
        @Volatile private var wanted = false
        @Volatile private var title = ""
        @Volatile private var text = ""
        @Volatile private var percent = -1

        fun start(ctx: Context) {
            wanted = true
            if (running) return
            try {
                manager(ctx).cancel(NOTIF_DONE_ID)
                androidx.core.content.ContextCompat.startForegroundService(ctx, Intent(ctx, DownloadService::class.java))
            } catch (_: Exception) {
            }
        }

        fun stop(ctx: Context) {
            wanted = false
            if (running) {
                stopNow(ctx)
            } else {
                // Detenerlo antes de que alcance a mostrar su notificación haría que Android cierre la app.
                Handler(Looper.getMainLooper()).postDelayed({ if (!wanted) stopNow(ctx) }, 3000)
            }
        }

        private fun stopNow(ctx: Context) {
            try {
                ctx.stopService(Intent(ctx, DownloadService::class.java))
            } catch (_: Exception) {
            }
        }

        /** Cambia el texto y el avance de la notificación. Con percent negativo la barra queda indeterminada. */
        fun update(ctx: Context, newTitle: String, newText: String, newPercent: Int) {
            title = newTitle
            text = newText
            percent = newPercent
            if (!running) return
            try {
                manager(ctx).notify(NOTIF_ID, progressNotification(ctx))
            } catch (_: Exception) {
            }
        }

        /** Aviso de que la cola terminó, para cuando el usuario está en otra app. */
        fun finished(ctx: Context, doneTitle: String, doneText: String) {
            try {
                channel(ctx, CHANNEL_DONE, "Descargas terminadas", NotificationManager.IMPORTANCE_DEFAULT)
                manager(ctx).notify(
                    NOTIF_DONE_ID,
                    Notification.Builder(ctx, CHANNEL_DONE)
                        .setSmallIcon(R.drawable.ic_vdp_check)
                        .setContentTitle(doneTitle)
                        .setContentText(doneText)
                        .setAutoCancel(true)
                        .setContentIntent(openApp(ctx))
                        .build()
                )
            } catch (_: Exception) {
            }
        }

        private fun manager(ctx: Context): NotificationManager =
            ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        private fun channel(ctx: Context, id: String, name: String, importance: Int) {
            val nm = manager(ctx)
            if (nm.getNotificationChannel(id) == null) {
                nm.createNotificationChannel(NotificationChannel(id, name, importance))
            }
        }

        private fun openApp(ctx: Context): PendingIntent =
            PendingIntent.getActivity(
                ctx, 0, ctx.packageManager.getLaunchIntentForPackage(ctx.packageName),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )

        private fun progressNotification(ctx: Context): Notification {
            channel(ctx, CHANNEL, "Descargas", NotificationManager.IMPORTANCE_LOW)
            return Notification.Builder(ctx, CHANNEL)
                .setSmallIcon(R.drawable.ic_vdp_download)
                .setContentTitle(title.ifBlank { "Video Downloader Pro" })
                .setContentText(text.ifBlank { "Descargando en segundo plano" })
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setProgress(100, percent.coerceIn(0, 100), percent < 0)
                .setContentIntent(openApp(ctx))
                .build()
        }
    }
}
