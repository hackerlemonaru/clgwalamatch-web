# Android app

A thin WebView shell around the deployed web app, built by GitHub Actions on
every push that touches `android/`.

## Why a shell and not a rewrite

Everything that makes the product is already a responsive, phone-first Next.js
app with server actions, cookies and R2 media. A native rewrite would be a
second codebase to keep in sync at zero user benefit. The shell adds only what
the browser cannot: a launcher icon, an installable package, and the permission
plumbing Android requires for geolocation, the microphone and the file picker.

## Get an APK

1. Push to `main` (any change under `android/`).
2. GitHub → Actions → **Android** → the run → Artifacts → `clgwalamatch-debug-apk`.
3. Install it on a phone with "install unknown apps" allowed, or `adb install app-debug.apk`.

Locally, with Android Studio or a Gradle 8.7+ JDK 17 toolchain:

```bash
cd android
gradle assembleDebug          # app/build/outputs/apk/debug/app-debug.apk
APP_URL=http://10.0.2.2:3100 gradle assembleDebug   # against a local dev server
```

`APP_URL` is baked in at build time (`BuildConfig.APP_URL`). In CI it comes from
the repository variable `APP_URL`, defaulting to `https://clgwalamatch.in`.

## How updates go live

This is the important part, and it is the same answer for every stack like this:

| What changed                                                       | How it reaches the user                                                                | Delay         |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | ------------- |
| Anything in `app/`, `lib/`, `server/` — pages, copy, bugs, colours | Deploy the web app. The shell loads the URL on launch, so every installed phone has it | seconds       |
| A native capability — new permission, deep link, splash            | New APK: push to `main`, download the artifact, install                                | minutes       |
| A Play Store release                                               | Signed AAB, upload to a track                                                          | hours, review |

So **the web deploy is the live update channel**. There is no "update the app"
step for product work — that is the whole reason the shell is kept this thin.
Two rules keep it true:

1. Never cache the document. The WebView uses `LOAD_DEFAULT` and the app already
   sets `Cache-Control: no-store` on `/api/*`; do not add a service worker that
   serves a stale shell.
2. Keep every product change in the web app. The moment a feature lives in Java
   it needs an APK and a store review.

If you later want to ship shell changes without the Play Store, the options are
Play's internal testing track (free, minutes), Firebase App Distribution (free),
or a self-hosted OTA updater — but only ever for the shell, never for the web
bundle, because the web bundle is already live.

## Signing for a real release

Debug APKs are for testing. For a Play upload:

```bash
keytool -genkeypair -v -keystore release.jks -alias clgwalamatch \
  -keyalg RSA -keysize 2048 -validity 10000
```

Keep `release.jks` out of the repository (add it to `.gitignore`), and store the
keystore, alias and both passwords as repository secrets
(`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`). The workflow builds debug APKs
today; wire those secrets into a `signingConfigs` block when the first Play
release is actually planned.

## Permissions, and why each exists

| Permission             | Used for                               | When it is asked                                        |
| ---------------------- | -------------------------------------- | ------------------------------------------------------- |
| `INTERNET`             | the whole app                          | install                                                 |
| `ACCESS_FINE_LOCATION` | the sign-in safety beacon              | on the sign-in screen, after the in-app rationale sheet |
| `RECORD_AUDIO`         | voice notes in chat                    | first time the mic is tapped                            |
| `VIBRATE`              | `navigator.vibrate` inside the WebView | never prompted                                          |

No background service, no location listener, no third-party SDK. The app cannot
read location on its own: only the page's `getCurrentPosition`, after both the
in-app sheet and the Android prompt.

## What the shell does

- loads `APP_URL`, keeps history for the back button,
- opens anything off-origin in the system browser (mailto:, UPI, college sites),
- forwards the file picker so photo upload works,
- grants mic/geolocation to web content only after the Android permission,
- pull-to-refresh,
- accepts third-party cookies so the Google OAuth round trip completes.
