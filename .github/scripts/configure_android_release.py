#!/usr/bin/env python3
"""Configura versão crescente e assinatura KMZ no projeto Android gerado.

Uso: configure_android_release.py <android/app/build.gradle> <versionCode> <versionName> [--signed]

Sem --signed, apenas grava versionCode/versionName (build de CI/debug).
Com --signed, injeta signingConfig lendo keystore/senhas de variáveis de
ambiente (KMZ_KEYSTORE_PATH, KMZ_KEYSTORE_PASSWORD, KMZ_KEY_ALIAS,
KMZ_KEY_PASSWORD). Nenhum segredo é escrito no arquivo.
"""
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
version_code = sys.argv[2]
version_name = sys.argv[3]
signed = "--signed" in sys.argv[4:]

if not version_code.isdigit() or int(version_code) <= 1:
    raise SystemExit("versionCode inválido")
if not re.fullmatch(r"[0-9A-Za-z.+_-]+", version_name):
    raise SystemExit("versionName inválido")

text = path.read_text(encoding="utf-8")

text, n = re.subn(r"versionCode\s+\d+", f"versionCode {version_code}", text, count=1)
if n != 1:
    raise SystemExit("versionCode não encontrado no build.gradle gerado")
text, n = re.subn(r'versionName\s+"[^"]*"', f'versionName "{version_name}"', text, count=1)
if n != 1:
    raise SystemExit("versionName não encontrado no build.gradle gerado")

if signed:
    if "kmzRelease" not in text:
        signing = """
    signingConfigs {
        kmzRelease {
            storeFile file(System.getenv("KMZ_KEYSTORE_PATH"))
            storePassword System.getenv("KMZ_KEYSTORE_PASSWORD")
            keyAlias System.getenv("KMZ_KEY_ALIAS")
            keyPassword System.getenv("KMZ_KEY_PASSWORD")
            storeType "PKCS12"
        }
    }
"""
        # Insere logo após a abertura do bloco android {
        text, n = re.subn(r"(android\s*\{\n)", r"\1" + signing, text, count=1)
        if n != 1:
            raise SystemExit("bloco android { não encontrado")
    # Liga a assinatura ao buildType release (primeiro 'release {' após buildTypes)
    if "signingConfig signingConfigs.kmzRelease" not in text:
        text, n = re.subn(
            r"(buildTypes\s*\{\s*\n\s*release\s*\{\n)",
            r"\1            signingConfig signingConfigs.kmzRelease\n",
            text,
            count=1,
        )
        if n != 1:
            raise SystemExit("buildTypes.release não encontrado")

path.write_text(text, encoding="utf-8")
print(f"Android configurado: versionCode={version_code} versionName={version_name} signed={signed}")
