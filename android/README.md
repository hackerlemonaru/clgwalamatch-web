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

## Google sign-in (Custom Tab + App Links)

Google's OAuth endpoint refuses embedded WebViews (`disallowed_useragent`) and
its policy forbids them outright, so the Google button leaves the WebView:

1. `shouldOverrideUrlLoading` spots `accounts.google.*` and opens a **Chrome
   Custom Tab** — the user's real browser session, visible address bar.
2. Google returns to `https://www.clgwalamatch.in/api/auth/callback/google`.
   The manifest declares that path as a verified **App Link**, so Android hands
   it back to `MainActivity`, which loads it in the WebView. The session cookie
   is then written where the page lives and the app is signed in.
3. Verification is `/.well-known/assetlinks.json`, served by
   `app/api/assetlinks/route.ts` from two environment variables:
   `ANDROID_SHA256_FINGERPRINTS` (colon-separated, comma for several) and
   `ANDROID_PACKAGE_NAME` (default `in.clgwalamatch.app`). Until the fingerprint
   is set the JSON is `[]`, the link stays unverified and the callback simply
   finishes in the browser instead.

Get the fingerprint from the signing key:

```bash
keytool -list -v -keystore release.jks -alias clgwalamatch | grep SHA256
```

The debug APK is signed by the debug keystore, so it needs _that_ fingerprint
(`~/.android/debug.keystore`, password `android`) to test the return path. Email
and password sign-in stay inside the WebView, untouched.

**This path needs one run on a physical device.** It is the reviewed plan, not a
verified fix: no emulator or phone has completed it yet.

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
- sends `accounts.google.*` to a Chrome Custom Tab, never to the WebView, and
  takes the callback back over an https App Link, so Google never answers
  `disallowed_useragent`.
