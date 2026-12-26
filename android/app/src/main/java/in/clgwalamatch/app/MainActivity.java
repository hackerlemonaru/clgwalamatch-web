package in.clgwalamatch.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.browser.customtabs.CustomTabsIntent;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

import java.util.ArrayList;
import java.util.List;

/**
 * The Android shell.
 *
 * A WebView with exactly the bridges a Next.js app needs to feel native:
 * geolocation (city discovery + the sign-in safety beacon), a file chooser
 * (photo upload), microphone + camera (voice notes and calls), pull-to-refresh
 * and OAuth-friendly cookies. Everything the product does lives on the server,
 * so a web deploy updates every installed app with no store review.
 *
 * Google sign-in does not run in this WebView. Google's OAuth endpoint answers
 * `disallowed_useragent` to any embedded WebView, and its policy forbids it
 * outright. The Chrome Custom Tab runs the whole OAuth exchange (state cookie,
 * Google consent, callback, session cookie), lands on /app-handoff, and that
 * page sends a single-use one-time token back over clgwalamatch://auth. This
 * activity turns that deep link into /app-auth in the WebView, which swaps the
 * token for a session cookie in the WebView's own cookie jar. Email and
 * password stay in the WebView.
 *
 * Deliberately absent: native network code, analytics SDKs, background
 * services, and any location listener. The only way location can be read is the
 * Android permission the user grants plus the page's own getCurrentPosition.
 * There is no continuous tracking in this app.
 */
public class MainActivity extends Activity {

    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int LOCATION_PERMISSION_REQUEST = 1002;
    private static final int MEDIA_PERMISSION_REQUEST = 1003;
    private static final int STARTUP_PERMISSION_REQUEST = 1004;
    private static final String PREFS = "cwm_shell";
    private static final String PREF_PERMISSIONS_ASKED = "permissions_asked_v1";

    private String startUrl;
    private WebView webView;
    private SwipeRefreshLayout refreshLayout;
    private ValueCallback<Uri[]> pendingFileCallback;
    private GeolocationPermissions.Callback pendingGeoCallback;
    private String pendingGeoOrigin;
    private PermissionRequest pendingPermissionRequest;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        startUrl = BuildConfig.APP_URL;

        FrameLayout root = new FrameLayout(this);
        root.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        refreshLayout = new SwipeRefreshLayout(this);
        refreshLayout.setColorSchemeColors(Color.parseColor("#E58A9B"));

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.parseColor("#121212"));

        refreshLayout.addView(webView);
        root.addView(refreshLayout);
        setContentView(root);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setGeolocationEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        // Nothing the app loads is ever allowed to be read over plain http.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSafeBrowsingEnabled(true);
        // Lets server logs and the owner distinguish the shell from mobile web.
        settings.setUserAgentString(settings.getUserAgentString() + " clgwalamatchApp/1");

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        // Google's OAuth run happens in the browser now, not here; this stays on
        // so any third-party embed on our own pages keeps its cookies.
        cookies.setAcceptThirdPartyCookies(webView, true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
                String host = uri.getHost() == null ? "" : uri.getHost();
                String path = uri.getPath() == null ? "" : uri.getPath();

                // Our own deep link is handled by the intent filter; never load
                // it in the WebView.
                if ("clgwalamatch".equals(scheme)) return true;

                // Google sign-in started from the app: the whole start has to
                // happen in the Custom Tab so Chrome owns the state cookie and
                // the callback, then /app-handoff returns the token here.
                if (isOurHost(host) && path.startsWith("/api/app/google-start")) {
                    openInCustomTab(uri);
                    return true;
                }

                // Never let Google see a WebView: it answers `disallowed_useragent`
                // and its OAuth policy forbids embedded user-agents outright.
                if (isGoogleAuthHost(host)) {
                    openInCustomTab(uri);
                    return true;
                }

                if (isOurHost(host)) return false;

                // Anything else — mailto:, UPI, a college site — belongs to the OS.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException ignored) {
                    // No app can handle it; staying on the page is correct.
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                refreshLayout.setRefreshing(false);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(
                    String origin, GeolocationPermissions.Callback callback) {
                if (hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)) {
                    callback.invoke(origin, true, false);
                    return;
                }
                pendingGeoCallback = callback;
                pendingGeoOrigin = origin;
                requestPermissions(
                        new String[] {
                                Manifest.permission.ACCESS_FINE_LOCATION,
                                Manifest.permission.ACCESS_COARSE_LOCATION
                        },
                        LOCATION_PERMISSION_REQUEST);
            }

            /**
             * Microphone (voice notes, calls) and camera (video calls). Android
             * needs the runtime permission before the WebView can be granted
             * the capture resource.
             */
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                boolean wantsAudio = false;
                boolean wantsVideo = false;
                for (String resource : request.getResources()) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) wantsAudio = true;
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) wantsVideo = true;
                }
                if (!wantsAudio && !wantsVideo) {
                    request.deny();
                    return;
                }

                List<String> missing = new ArrayList<>();
                if (wantsAudio && !hasPermission(Manifest.permission.RECORD_AUDIO)) {
                    missing.add(Manifest.permission.RECORD_AUDIO);
                }
                if (wantsVideo && !hasPermission(Manifest.permission.CAMERA)) {
                    missing.add(Manifest.permission.CAMERA);
                }

                if (missing.isEmpty()) {
                    grantMedia(request);
                    return;
                }
                if (pendingPermissionRequest != null) pendingPermissionRequest.deny();
                pendingPermissionRequest = request;
                requestPermissions(missing.toArray(new String[0]), MEDIA_PERMISSION_REQUEST);
            }

            @Override
            public boolean onShowFileChooser(
                    WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFileCallback != null) pendingFileCallback.onReceiveValue(null);
                pendingFileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), FILE_CHOOSER_REQUEST);
                    return true;
                } catch (ActivityNotFoundException error) {
                    pendingFileCallback = null;
                    return false;
                }
            }
        });

        refreshLayout.setOnRefreshListener(() -> webView.reload());

        // A cold start from clgwalamatch://auth goes straight to /app-auth.
        String deepLink = authCompleteUrl(getIntent());
        if (deepLink != null) {
            webView.loadUrl(deepLink);
        } else {
            webView.loadUrl(startUrl);
            // A launch from an https App Link (OAuth callback) has a URL to open.
            handleViewIntent(getIntent());
        }

        // Ask for the app's required permissions once on first launch
        // (location, microphone, camera, notifications on Android 13+).
        requestStartupPermissionsOnce();
    }

    /** docs: accounts.google.com, and the ccTLD spellings like accounts.google.co.in. */
    private static boolean isGoogleAuthHost(String host) {
        String lower = host.toLowerCase();
        return lower.equals("accounts.google.com") || lower.startsWith("accounts.google.");
    }

    private boolean isOurHost(String host) {
        String appHost = Uri.parse(startUrl).getHost();
        if (appHost == null) return false;
        String lower = host.toLowerCase();
        String ours = appHost.toLowerCase();
        // `www.` and the apex are the same product; APP_URL names only one.
        return lower.equals(ours)
                || lower.endsWith("." + ours)
                || ours.endsWith("." + lower);
    }

    /**
     * The browser gets a real, user-verifiable chrome:// tab with the user's own
     * Google session. The handoff page sends the session back over our deep
     * link.
     */
    private void openInCustomTab(Uri uri) {
        try {
            CustomTabsIntent tab = new CustomTabsIntent.Builder().setShowTitle(true).build();
            tab.launchUrl(this, uri);
        } catch (ActivityNotFoundException noBrowser) {
            // No Custom Tabs provider: the system browser is the next best thing,
            // and it is still not a WebView.
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (ActivityNotFoundException ignored) {
                // Nothing can open it; the page's own error state is the truth.
            }
        }
    }

    /**
     * Turns clgwalamatch://auth?token=…&next=… into the WebView URL that
     * exchanges the one-time token for a session cookie inside the app.
     */
    private String authCompleteUrl(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return null;
        Uri data = intent.getData();
        if (data == null) return null;
        String scheme = data.getScheme() == null ? "" : data.getScheme().toLowerCase();
        String host = data.getHost() == null ? "" : data.getHost().toLowerCase();
        if (!"clgwalamatch".equals(scheme) || !"auth".equals(host)) return null;
        String token = data.getQueryParameter("token");
        if (token == null || token.isEmpty()) return null;
        String next = data.getQueryParameter("next");
        if (next == null || !next.startsWith("/") || next.startsWith("//")) {
            next = "/discover";
        }
        String base = startUrl.endsWith("/")
                ? startUrl.substring(0, startUrl.length() - 1)
                : startUrl;
        return base + "/app-auth?token=" + Uri.encode(token) + "&next=" + Uri.encode(next);
    }

    /**
     * `/api/auth/callback/google` or another verified https App Link arriving
     * while the app is running. Loading it here keeps the app on our domain.
     */
    private void handleViewIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri data = intent.getData();
        if (data == null || webView == null) return;
        String host = data.getHost() == null ? "" : data.getHost();
        if (!isOurHost(host)) return;
        webView.loadUrl(data.toString());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (webView == null) return;
        String deepLink = authCompleteUrl(intent);
        if (deepLink != null) {
            webView.loadUrl(deepLink);
            return;
        }
        handleViewIntent(intent);
    }

    private boolean hasPermission(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void grantMedia(PermissionRequest request) {
        List<String> grant = new ArrayList<>();
        for (String resource : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)
                    && hasPermission(Manifest.permission.RECORD_AUDIO)) {
                grant.add(resource);
            }
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)
                    && hasPermission(Manifest.permission.CAMERA)) {
                grant.add(resource);
            }
        }
        if (grant.isEmpty()) request.deny();
        else request.grant(grant.toArray(new String[0]));
    }

    /**
     * One prompt round for everything the product uses: location (city
     * discovery), microphone (voice notes/calls), camera (video calls) and
     * notifications on Android 13+. Asked once on first launch; denied
     * permissions are asked again only when a feature needs them.
     */
    private void requestStartupPermissionsOnce() {
        SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        if (prefs.getBoolean(PREF_PERMISSIONS_ASKED, false)) return;
        prefs.edit().putBoolean(PREF_PERMISSIONS_ASKED, true).apply();

        List<String> wanted = new ArrayList<>();
        if (!hasPermission(Manifest.permission.ACCESS_FINE_LOCATION)) {
            wanted.add(Manifest.permission.ACCESS_FINE_LOCATION);
            wanted.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        if (!hasPermission(Manifest.permission.RECORD_AUDIO)) {
            wanted.add(Manifest.permission.RECORD_AUDIO);
        }
        if (!hasPermission(Manifest.permission.CAMERA)) {
            wanted.add(Manifest.permission.CAMERA);
        }
        if (Build.VERSION.SDK_INT >= 33
                && !hasPermission(Manifest.permission.POST_NOTIFICATIONS)) {
            wanted.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (wanted.isEmpty()) return;
        requestPermissions(wanted.toArray(new String[0]), STARTUP_PERMISSION_REQUEST);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);

        if (requestCode == LOCATION_PERMISSION_REQUEST && pendingGeoCallback != null) {
            boolean granted = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
            // A denial is a valid answer: the beacon row simply keeps no pin.
            pendingGeoCallback.invoke(pendingGeoOrigin, granted, false);
            pendingGeoCallback = null;
            pendingGeoOrigin = null;
        }

        if (requestCode == MEDIA_PERMISSION_REQUEST && pendingPermissionRequest != null) {
            grantMedia(pendingPermissionRequest);
            pendingPermissionRequest = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST) {
            if (pendingFileCallback != null) {
                pendingFileCallback.onReceiveValue(
                        WebChromeClient.FileChooserParams.parseResult(resultCode, data));
                pendingFileCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    /** Back goes through history first, then leaves the app. */
    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) {
            CookieManager.getInstance().flush();
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
