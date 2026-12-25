# Avisos de terceiros — KMZ TomPlay

O código próprio do KMZ TomPlay é proprietário (ver `LICENSE`). Os componentes
abaixo continuam sob as licenças dos respectivos autores; esta página não
altera esses direitos.

## Componentes LGPL

### SoundTouch Library

- Uso: motor nativo de pitch-shift com preservação de tempo.
- Licença: GNU Lesser General Public License v2.1 (LGPL-2.1), conforme o texto
  incluído em
  `capacitor-soundtouch/android/src/main/cpp/soundtouch/LICENSE-SOUNDTOUCH-LGPL.txt`.
- Autor original: Olli Parviainen e contribuidores.
- O código-fonte correspondente usado pelo KMZ TomPlay está neste repositório em
  `capacitor-soundtouch/android/src/main/cpp/soundtouch/`, junto com o código
  de integração JNI em `capacitor-soundtouch/`. Quem recebe o aplicativo pode
  obter esse código-fonte pelo repositório oficial e recompilar o componente
  nos termos da LGPL-2.1.

### lamejs (@breezystack/lamejs)

- Uso: codificação/exportação MP3.
- Licença declarada pelo pacote: LGPL-3.0.
- O pacote é obtido pelo npm na versão travada em `package-lock.json`; o texto
  e os avisos da licença acompanham o pacote de origem e devem ser mantidos em
  qualquer redistribuição.

## Outros componentes principais

As dependências JavaScript/Android são resolvidas pelo npm e pelo Gradle nas
versões travadas/declaradas no projeto. Entre elas:

- Capacitor e plugins oficiais — MIT.
- React e ReactDOM — MIT.
- Vite, Tailwind CSS, PostCSS e Autoprefixer — MIT.
- Lucide React — ISC.
- Fontsource Roboto Mono e Roboto Slab — licenças das fontes/pacotes de origem
  (OFL/MIT, conforme cada pacote).

Os avisos completos de copyright e licença de cada pacote permanecem nos
arquivos de origem (`node_modules/<pacote>/LICENSE*` após `npm ci`) e devem ser
preservados quando o aplicativo ou seu código for redistribuído.
