package in.clgwalamatch.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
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

/**
 * The Android shell.
 *
 * A WebView with exactly the bridges a Next.js app needs to feel native:
 * geolocation (the sign-in safety beacon), a file chooser (photo upload), a
 * microphone (voice notes), pull-to-refresh and OAuth-friendly cookies.
 * Everything the product does lives on the server, so a web deploy updates
 * every installed app with no store review — see android/README.md.
 *
 * Google sign-in does not run in this WebView. Google's OAuth endpoint answers
 * `disallowed_useragent` to any embedded WebView, and its policy forbids it
 * outright, so accounts.google.* is handed to a Chrome Custom Tab and the
 * callback comes back to us over an https App Link (see
 * app/api/assetlinks/route.ts). Email and password stay in the WebView.
 *
 * Deliberately absent: native network code, analytics SDKs, background
 * services, and any location listener. The only way location can be read is the
 * page's own getCurrentPosition, after the in-app rationale sheet and the
 * Android prompt. There is no continuous tracking in this app.
 */
public class MainActivity extends Activity {

    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int LOCATION_PERMISSION_REQUEST = 1002;
    private static final int AUDIO_PERMISSION_REQUEST = 1003;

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
                String host = uri.getHost() == null ? "" : uri.getHost();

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

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                boolean wantsAudio = false;
                for (String resource : request.getResources()) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) wantsAudio = true;
                }
                if (!wantsAudio) {
                    request.deny();
                    return;
                }
                if (hasPermission(Manifest.permission.RECORD_AUDIO)) {
                    request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    return;
                }
                pendingPermissionRequest = request;
                requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, AUDIO_PERMISSION_REQUEST);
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

        webView.loadUrl(startUrl);
        // A launch from an App Link (the OAuth callback) has a URL to open.
        handleViewIntent(getIntent());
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
     * Google session. Verified App Links bring the callback back here.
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
     * `/api/auth/callback/google` arriving from the Custom Tab. Loading it here
     * means the session cookie is written into this WebView's cookie store, so
     * the app is signed in when the shell comes back to the front.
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
        handleViewIntent(intent);
    }

    private boolean hasPermission(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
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

        if (requestCode == AUDIO_PERMISSION_REQUEST && pendingPermissionRequest != null) {
            boolean granted = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) {
                pendingPermissionRequest.grant(
                        new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                pendingPermissionRequest.deny();
            }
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
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
