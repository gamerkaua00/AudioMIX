# AudioMIX

App Android para cantores adaptarem o tom de playbacks/MP3s à sua extensão vocal,
sem alterar a velocidade do áudio. Feito com React + Vite + Capacitor.

## Funcionalidades

- Transposição de tom de -3 a +3 semitons, com tempo preservado (motor nativo SoundTouch)
- EQ de 3 bandas (graves / médios / agudos) + compressor
- Atenuador de vocais (para faixas estéreo)
- Biblioteca local (IndexedDB) com renomear / organizar por playlist
- Exportação para MP3 e partilha nativa (WhatsApp, Telegram, e-mail, etc.)
- 100% offline: nenhum áudio é enviado para servidores

## Arquitetura

```
src/App.jsx              -> UI + lógica de áudio (Web Audio API)
capacitor-soundtouch/     -> Plugin Capacitor nativo (Android) que expõe o
                             pitch-shift real via SoundTouch Library (JNI/C++)
.github/workflows/        -> CI: builda o APK a cada push/PR
```

O motor de pitch-shift roda em C++ nativo (não em JS) para ter qualidade e
performance adequadas em dispositivos móveis. Ver `capacitor-soundtouch/README`
(se existir) ou os comentários em `App.jsx` (`applyNativePitchShift`) para
detalhes de como o PCM trafega entre JS e o código nativo.

## Rodando localmente

```bash
npm ci
npm run dev          # preview no navegador (sem plugin nativo - ver nota abaixo)
```

> **Nota:** no navegador (`npm run dev`), o pitch-shift nativo não está
> disponível (é exclusivo do Android via Capacitor). A exportação mostra um
> aviso e sai sem alteração de tom nesse modo — use um APK real para testar
> a funcionalidade completa.

## Gerando o APK

O GitHub Actions (`.github/workflows/build-apk.yml`) verifica o motor de
pitch e compila um APK **debug** como artifact a cada push/PR, sem publicar
release automaticamente.

Release oficial é **manual**: Actions → *Build APK AudioMIX* → *Run workflow*
na `main` com `publish_release=true`. Nesse modo o workflow:

1. Instala dependências travadas (`npm ci`) e roda os testes;
2. Monta o projeto Android via Capacitor (`cap add android` + `cap sync android`);
3. Grava `versionCode` crescente (`10000 + número da execução`) e
   `versionName` da versão do `package.json` + número da execução;
4. Compila `assembleRelease` assinado com a chave KMZ fixa (secrets
   `KMZ_KEYSTORE_BASE64`, `KMZ_KEYSTORE_PASSWORD`, `KMZ_KEY_ALIAS` e
   `KMZ_KEY_PASSWORD`); sem secrets, a publicação falha em vez de sair debug;
5. Publica `AudioMIX-android.apk` + `SHA256SUMS.txt` em **Releases**.

Como pacote (`com.kauamazur.audiomix`) e chave de assinatura não mudam entre
releases oficiais, o Android atualiza por cima mantendo os dados. Quem tinha
um APK debug antigo precisa desinstalar **uma única vez** antes da primeira
release assinada.

Para compilar localmente é preciso Android SDK + NDK instalados:

```bash
npm ci
npm run android:build   # vite build + cap sync android
cd android && ./gradlew assembleDebug
```

## Nome e pacote (decisão pendente)

Nome exibido e pacote foram mantidos por enquanto: **AudioMIX** /
`com.kauamazur.audiomix`. Antes de divulgar ou ir para a Play Store, vale
decidir um nome mais próprio (já existe outro AudioMix na loja) e, se for
trocar o pacote para algo como `com.kmz.audiomix`, fazer isso **antes** da
primeira divulgação: trocar o pacote depois faz o Android tratar como outro
app, sem atualizar por cima.

## Licença

O código próprio do AudioMIX é **proprietário** — ver `LICENSE`. O repositório
público é para consulta/portfólio e não concede licença de código aberto sobre
o código próprio.

Componentes de terceiros mantêm as licenças dos autores, inclusive
**SoundTouch** (LGPL-2.1, texto em
`capacitor-soundtouch/android/src/main/cpp/soundtouch/LICENSE-SOUNDTOUCH-LGPL.txt`,
com código-fonte correspondente neste repositório) e **lamejs** (LGPL-3.0).
Detalhes em `THIRD-PARTY-NOTICES.md`.
