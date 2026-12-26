# YouTube Music con mezcla entre canciones

Dos versiones modificadas de [Pear Desktop](https://github.com/pear-devs/pear-desktop) que mezclan una canción con la siguiente en vez de cortar. Cada una se instala como app aparte, con sus propios datos, y puede convivir con la app original.

> [!IMPORTANT]
> Proyecto personal y no oficial. No está afiliado a Google, YouTube, Apple, Spotify ni Pear, ni cuenta con su respaldo. Las marcas pertenecen a sus dueños.

El README original está en [`README.md`](../README.md).

## ¿Cuál elegir?

| | [AutoMix](https://github.com/giarf/pear-desktop/tree/automix) | [Crossfade](https://github.com/giarf/pear-desktop/tree/crossfade) |
|---|---|---|
| Qué hace | Analiza las dos canciones y busca una mezcla al ritmo; si no calzan, hace un fundido | Baja una canción mientras sube la otra |
| Al elegir otra canción | Espera unos segundos, prepara la mezcla y cambia | Cambia de inmediato, con fundido |
| Al reanudar tras una pausa | El sonido sube suave | El sonido sube suave |
| Consulta a Apple Music | Sí, se puede apagar | No |

**No actives los dos plugins en la misma app:** ambos controlan el volumen.

### Cómo se usa AutoMix

- **Al final de una canción** mezcla sola con la siguiente.
- **Al hacer clic en otra canción**, o en "siguiente", la actual sigue sonando mientras se prepara la mezcla, igual que con **Mix now**. El botón muestra cuál viene. En las pruebas, la canción nueva empezó a oírse casi siempre entre 7,5 y 12 segundos después del clic; los casos más lentos llegaron a unos 25.
- Si eliges varias seguidas, vale la última. Si la preparación falla, hace un fundido simple. En pausa, el cambio es inmediato.
- **El botón AutoMix** enciende o apaga todo. Apagado, las canciones cambian directo y sin mezcla. El estado se recuerda.

## Compilar

Necesitas Git, Node.js 22 o superior y conexión a internet. En macOS, también las herramientas de línea de comandos de Xcode.

Estos pasos se comprobaron desde clones limpios en un Mac con Apple Silicon y Node.js 26. La versión de Linux x64 **también se compiló desde ese Mac**; no se probó compilar en Linux.

### AutoMix (pnpm 11)

```sh
git clone --single-branch --branch automix https://github.com/giarf/pear-desktop.git automix
cd automix
pnpm install --frozen-lockfile
pnpm exec electron-vite build
```

macOS arm64:

```sh
pnpm exec electron-builder --mac dir --arm64 -p never
codesign --force --deep --sign - "pack/mac-arm64/YouTube Music AutoMix.app"
```

Linux x64:

```sh
pnpm exec electron-builder --linux dir --x64 -p never -c.npmRebuild=false
```

### Crossfade (pnpm 12)

Esta rama exige pnpm 12. Con `npx` no hace falta instalarlo:

```sh
git clone --single-branch --branch crossfade https://github.com/giarf/pear-desktop.git crossfade
cd crossfade
npx pnpm@12 install --frozen-lockfile
npx pnpm@12 exec electron-vite build
```

macOS arm64:

```sh
npx pnpm@12 exec electron-builder --mac dir --arm64 -p never
codesign --force --deep --sign - "pack/mac-arm64/YouTube Music Crossfade.app"
```

Linux x64:

```sh
npx pnpm@12 exec electron-builder --linux dir --x64 -p never -c.npmRebuild=false
```

El resultado queda en `pack/mac-arm64/` o en `pack/linux-unpacked/`.

## Instalar

Los ejemplos usan AutoMix. Para Crossfade, cambia `AutoMix` por `Crossfade` y `automix` por `crossfade`, salvo donde se indica.

**macOS.** Si ya tenías una versión, ciérrala y muévela antes a otra carpeta.

```sh
ditto "pack/mac-arm64/YouTube Music AutoMix.app" "/Applications/YouTube Music AutoMix.app"
```

**Linux.** Copia la carpeta a una ruta nueva:

```sh
sudo mkdir /opt/youtube-music-automix
sudo cp -R pack/linux-unpacked/. /opt/youtube-music-automix/
sudo chown -R root:root /opt/youtube-music-automix
sudo chmod -R u=rwX,go=rX /opt/youtube-music-automix
```

Para que aparezca en el menú, crea `~/.local/share/applications/local.youtube-music-automix.desktop`:

```ini
[Desktop Entry]
Type=Application
Name=YouTube Music AutoMix
Exec=/opt/youtube-music-automix/youtube-music-automix
Icon=/opt/youtube-music-automix/resources/app.asar.unpacked/assets/generated/icons/png/512x512.png
Terminal=false
Categories=AudioVideo;Audio;Player;
StartupWMClass=local.youtube-music-automix
```

En Crossfade, el archivo se llama `youtube-music-crossfade.desktop` y `StartupWMClass` es `youtube-music-crossfade`, sin `local.`.

Al abrir la app por primera vez, inicia sesión. No hay actualizaciones automáticas: para actualizar, compila de nuevo.

## Configurar

- **AutoMix** viene activado, con estilo automático. Sus opciones están en el menú **Plugins → AutoMix [Beta]**. Entre canciones seguidas del mismo álbum no hay mezcla automática; se cambia en "Play albums without transitions".
- **Crossfade** viene desactivado. Actívalo en **Plugins → Crossfade [Beta]** y reinicia la app. En "Advanced" se ajustan los tiempos; los que usamos son entrada 3000 ms, salida 8000 ms, 10 segundos antes del final y escala lineal.

## Datos que se envían

- **Apple Music, solo AutoMix:** para encontrar el ritmo y las partes de cada canción, la app busca su título y artista en el catálogo de Apple, con el país configurado en el sistema. Usa el token público de la web de Apple Music y no necesita una cuenta. Es una API no oficial y puede dejar de funcionar; en ese caso, AutoMix usa su propio análisis.
  **Para apagarlo:** Plugins → AutoMix [Beta] → desmarca "Use Apple Music's song analysis (beats, phrases, vocals) when available".
- **YouTube:** las dos versiones piden el audio otra vez para poder mezclar, así que gastan más datos. AutoMix lo hace con la sesión iniciada en la app.
- **Spotify:** no hay conexión. AutoMix solo incluye curvas de mezcla inspiradas en su estilo.

## Problemas conocidos

- **Linux no se ha probado formalmente.** Solo se comprobó que compila y que el paquete contiene el mismo código que el de macOS.
- En macOS, AutoMix se probó sobre todo con mediciones de la señal de audio y sin sesión iniciada. Faltan pruebas largas, con cuenta y con teclas multimedia.
- El final natural de canciones muy largas, como las de 2 horas, usa un fundido simple.
- Cuando YouTube muestra un anuncio, la canción elegida puede empezar con él.
- Una vez, tras dos saltos rápidos, una canción se reinició o cambió sola. No se repitió ni se encontró la causa.
- Crossfade no mezcla al repetir una sola canción.
- Las dos dependen del funcionamiento interno de YouTube Music, así que un cambio en el sitio puede romperlas.

## Desinstalar

Cierra la app antes. Borrar la carpeta de datos elimina también la sesión y los ajustes.

| | App | Datos |
|---|---|---|
| macOS | `/Applications/YouTube Music AutoMix.app` | `~/Library/Application Support/YouTube Music AutoMix` |
| Linux | `/opt/youtube-music-automix` y el archivo `.desktop` | `~/.config/YouTube Music AutoMix` |

## Créditos

- [Pear Desktop](https://github.com/pear-devs/pear-desktop), de th-ch, pear-devs y sus colaboradores.
- AutoMix: [propuesta original](https://github.com/pear-devs/pear-desktop/pull/4749) de [SurajBhari](https://github.com/SurajBhari).
- Arreglo de Crossfade: [propuesta original](https://github.com/pear-devs/pear-desktop/pull/4774) de [junxiangzhan](https://github.com/junxiangzhan).

Las ramas conservan los commits y autores originales. Los cambios de este fork, hechos con ayuda de IA, están en commits aparte.

## Licencia

[MIT](../license), la misma del proyecto original.
