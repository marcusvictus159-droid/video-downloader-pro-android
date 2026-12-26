# 🎥 Video Downloader Pro — versión Android (APK)

Port a Android de [video-youtube-dowloader](https://github.com/RobertLYucra/video-youtube-dowloader) (Electron/Windows).
Usa **Capacitor** para la interfaz y la librería nativa **youtubedl-android** (yt-dlp + FFmpeg + Python embebidos) como motor.

## Qué trae
- Interfaz con navegación inferior (Nuevo, Descargas, Ajustes), tema automático/claro/oscuro y barras del sistema integradas.
- Videos MP4 (con tope de calidad) o audio MP3.
- **Listas completas**: al pegar el enlace de una lista (o tocar «Descargar lista» en el navegador de YouTube) se ven sus videos y se elige cuáles bajar. También sirve con canales. Cada video se guarda en cuanto termina: si uno falla, los demás siguen y se puede reintentar.
- **Carpetas automáticas**: cada lista queda en su carpeta y los videos sueltos se ordenan por sitio, por canal o en la carpeta que elijas.
- Cola de descargas con barra de progreso, ETA y botones para cancelar, reintentar y reanudar lo que quedó a medias.
- **Motor auto-actualizable**: se actualiza cada 2 días y, si una descarga falla, se actualiza (como mucho cada 6 horas) y reintenta solo.
- **Modo tanque**: 50 reintentos si se cae el internet.
- **Historial** para omitir videos ya descargados. El MP4 y el MP3 de un mismo video cuentan aparte.
- **Filtro anti-mixes**: de los mixes de YouTube (`list=RD…`), que no tienen fin, solo se baja el video del enlace.
- Recibe enlaces desde **Compartir** de otras apps (YouTube, Facebook, TikTok…).
- Guarda en `Descargas/VideoDownloaderPro` sin pedir permisos (Android 10+).

## Cómo se ordenan los archivos
```
Descargas/VideoDownloaderPro/
  Videos/
    YouTube/                      video suelto (por sitio)
    Curso de rescate/             lista de reproducción
      01 - Nudos.mp4
      02 - Anclajes.mp4
    Medicina/                     carpeta elegida a mano
      Curso de ECG/               lista bajada con esa carpeta elegida
  Audio/                          lo mismo, para los MP3
```
En **Ajustes → Carpetas** se cambia el orden de los videos sueltos y se quita la numeración de las listas. En los canales no se numera, porque el número cambiaría con cada video nuevo.

## Compilar el APK desde el celular (sin PC)
1. Crea un repositorio nuevo en GitHub y sube **todo el contenido de esta carpeta** (incluida `.github/`).
2. Ve a **Actions → Compilar APK → Run workflow** (también corre solo en cada push a `main`).
3. Cuando termine (unos 5 min), abre **Releases** y descarga `VideoDownloaderPro.apk`. Lo que se compila desde otra rama se publica como versión de prueba (*pre-release*).
4. Instálalo (permite «instalar apps de origen desconocido»).

El APK es *debug*: se instala directo, pero no sirve para Play Store (que además no admite este tipo de apps).

## Estructura
```
www/                  interfaz (HTML/CSS/JS)
native/               plugin Kotlin (yt-dlp), MainActivity y SharedStore
scripts/patch_android.py   parchea el proyecto Android generado por Capacitor
.github/workflows/    compilación en GitHub Actions
```
`android/` no se sube: se genera en cada compilación con `npx cap add android` + el parche.

## Iconos de los sitios
La tira «Navegar y descargar» usa una letra por sitio. Para mostrar tus propios iconos, copia PNG cuadrados a `www/icons/` con el nombre del sitio (`youtube.png`, `facebook.png`, `tiktok.png`, `instagram.png`, `x.png`, `vimeo.png`) y se verán automáticamente.

## Cambiar el icono
Reemplaza los PNG de 1024x1024 en `assets/` (`icon-only.png`, `icon-foreground.png` con fondo transparente e `icon-background.png`) y haz push: el workflow genera todos los tamaños.

## Notas
- Android 10 o superior (minSdk 29). Incluye arm64-v8a y armeabi-v7a.
- Las descargas siguen en segundo plano (servicio en primer plano con notificación). Si tu teléfono es muy agresivo con la batería (Xiaomi, Samsung…), quita la optimización de batería a la app.
- Si YouTube cambia algo, usa **Actualizar** en la tarjeta del motor.
- Para subir la versión de la librería, cambia `YTDL_VERSION` en `scripts/patch_android.py`.
- Descarga solo contenido propio o que tengas permiso de descargar.
