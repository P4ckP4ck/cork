# cork Android App (`cork-android.apk`)

Capacitor Android wrapper around `dist/mobile-pages/`, featuring:
- **Built-in QR code scanner** (`Scan QR Code` on the pairing screen — works without hosting GitHub Pages).
- **End-to-end encrypted (`AES-256-GCM`) GitHub Gist sync** and **Self-Hosted Relay / Tailscale sync**.
- **Native Android hardware back navigation** and `cork://` deep-link support.

## Building via GitHub Actions (Recommended)

Two GitHub Actions workflows build `cork-android.apk` automatically in the cloud (no local Android Studio required):

1. **[`.github/workflows/android-apk.yml`](../.github/workflows/android-apk.yml)** — Runs on pushes touching `src/mobile/**` or `mobile-app/**`, or via **Actions → Build Android APK → Run workflow**, and uploads the downloadable `cork-android-apk` artifact.
2. **[`.github/workflows/release.yml`](../.github/workflows/release.yml)** — Runs on version tags (`v*`) and attaches `cork-android.apk` directly to the GitHub Release.

## Persistent Release Signing (Optional)

Without signing secrets, GitHub Actions signs the release APK using Android's debug keystore so it installs immediately on Android devices.

If you want upgrades between APK releases to preserve app data without uninstalling first, generate one persistent keystore once and add four GitHub Repository Secrets (**Settings → Secrets and variables → Actions**):

```bash
# Linux / macOS
keytool -genkeypair -v -storetype PKCS12 -keystore cork-release.jks -alias cork -keyalg RSA -keysize 2048 -validity 10000
base64 -w 0 cork-release.jks   # paste into ANDROID_KEYSTORE_BASE64
```

```powershell
# Windows PowerShell
keytool -genkeypair -v -storetype PKCS12 -keystore cork-release.jks -alias cork -keyalg RSA -keysize 2048 -validity 10000
[Convert]::ToBase64String([IO.File]::ReadAllBytes("cork-release.jks")) | Set-Clipboard
```

- `ANDROID_KEYSTORE_BASE64` — Base64-encoded `.jks` keystore file
- `ANDROID_KEYSTORE_PASSWORD` — Keystore password
- `ANDROID_KEY_ALIAS` — Key alias (e.g. `cork`)
- `ANDROID_KEY_PASSWORD` — Key password

## Local Sync / Build (if Android SDK is installed)

```bash
# From repo root
npm run build

# Sync web assets into Android project
cd mobile-app
npm run sync

# Build APK locally
cd android
./gradlew assembleRelease
```
