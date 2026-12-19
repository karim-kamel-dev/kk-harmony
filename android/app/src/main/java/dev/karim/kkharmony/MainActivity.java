package dev.karim.kkharmony;

import android.Manifest;
import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;

import java.io.ByteArrayInputStream;
import java.io.OutputStream;
import java.util.Arrays;
import java.util.Collections;

/**
 * The whole app is the page: a WebView on the copy of the harmony page that ships in
 * assets/www. Nothing is fetched from the network, and the app does not ask for the INTERNET
 * permission, so a take never leaves the phone.
 *
 * The page is served over https://appassets.androidplatform.net (WebViewAssetLoader) instead of
 * file://, because a page on file:// is not a secure origin for getUserMedia: the mic request
 * from the page only works from a proper https origin.
 *
 * Two pieces of native plumbing the page needs:
 *  - the microphone: the WebView asks the app through onPermissionRequest, the app asks Android
 *    for RECORD_AUDIO, and the request is granted back to the page only once Android said yes.
 *    MODIFY_AUDIO_SETTINGS is declared as well: on this phone recording failed with RECORD_AUDIO
 *    alone until it was added (learned building Vocal Room).
 *  - saving the WAV: the page builds a blob, and a WebView does not save blob links on its own.
 *    Saver writes it into Downloads through MediaStore, in chunks.
 */
public final class MainActivity extends Activity {
    private static final String TAG = "HarmonyMic";
    private static final String ORIGIN = "https://" + WebViewAssetLoader.DEFAULT_DOMAIN;
    private static final String HOME = ORIGIN + "/assets/www/index.html";
    private static final int MIC = 1001, PICK = 1002;

    private PermissionRequest pendingMic;
    private volatile String micCallback = "not-seen";
    private String declaredPermissions = "unavailable";
    private ValueCallback<Uri[]> pendingPick;
    private WebView web;
    private final Saver saver = new Saver();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);

        try {
            String[] permissions = getPackageManager()
                    .getPackageInfo(getPackageName(), PackageManager.GET_PERMISSIONS).requestedPermissions;
            if (permissions != null && permissions.length > 0) {
                String[] shortNames = permissions.clone();
                for (int i = 0; i < shortNames.length; i++) {
                    shortNames[i] = shortNames[i].replaceFirst("^android\\.permission\\.", "");
                }
                declaredPermissions = String.join(",", shortNames);
            } else {
                declaredPermissions = "none";
            }
        } catch (PackageManager.NameNotFoundException e) {
            Log.w(TAG, "Could not read declared permissions", e);
        }

        getWindow().setStatusBarColor(Color.rgb(8, 9, 12));
        getWindow().setNavigationBarColor(Color.rgb(8, 9, 12));
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                WebResourceResponse asset = loader.shouldInterceptRequest(req.getUrl());
                if (asset != null && asset.getData() != null) return asset;
                // Nothing else is allowed in: the app has no network permission anyway.
                return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                        Collections.<String, String>emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest req) {
                runOnUiThread(new Runnable() {
                    public void run() {
                        Uri origin = req.getOrigin();
                        noteMic("seen");
                        Log.i(TAG, "Requested " + Arrays.toString(req.getResources()) + " from " + origin);
                        if (!"https".equals(origin.getScheme())
                                || !WebViewAssetLoader.DEFAULT_DOMAIN.equals(origin.getHost())
                                || (origin.getPort() != -1 && origin.getPort() != 443)
                                || !Arrays.asList(req.getResources()).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                            noteMic("rejected-origin-or-resource");
                            req.deny();
                            return;
                        }
                        if (micGranted()) {
                            grantAudio(req);
                            return;
                        }
                        if (pendingMic != null) {
                            noteMic("busy");
                            req.deny();
                            return;
                        }
                        noteMic("android-prompt");
                        pendingMic = req;
                        requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, MIC);
                    }
                });
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest req) {
                if (pendingMic == req) pendingMic = null;
                noteMic("canceled");
            }

            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (pendingPick != null) pendingPick.onReceiveValue(null);
                pendingPick = cb;
                try {
                    Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                            .setType("audio/*")
                            .addCategory(Intent.CATEGORY_OPENABLE);
                    startActivityForResult(pick, PICK);
                    return true;
                } catch (Exception e) {
                    pendingPick = null;
                    cb.onReceiveValue(null);
                    return true;
                }
            }
        });

        web.addJavascriptInterface(saver, "AndroidSave");
        web.addJavascriptInterface(new Diagnostics(), "AndroidMic");
        setContentView(web);
        web.loadUrl(HOME);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == MIC && pendingMic != null) {
            PermissionRequest req = pendingMic;
            pendingMic = null;
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) grantAudio(req);
            else {
                noteMic("android-denied");
                req.deny();
            }
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK && pendingPick != null) {
            ValueCallback<Uri[]> cb = pendingPick;
            pendingPick = null;
            Uri uri = result == RESULT_OK && data != null ? data.getData() : null;
            cb.onReceiveValue(uri == null ? null : new Uri[] { uri });
        }
    }

    @Override
    protected void onDestroy() {
        if (pendingMic != null) {
            pendingMic.deny();
            pendingMic = null;
        }
        saver.abort();
        if (web != null) {
            web.removeJavascriptInterface("AndroidSave");
            web.removeJavascriptInterface("AndroidMic");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private boolean micGranted() {
        return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    private void noteMic(String status) {
        micCallback = status;
        Log.i(TAG, "WebView audio callback: " + status + "; Android grant=" + micGranted());
    }

    private void grantAudio(PermissionRequest request) {
        request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
        noteMic("granted-audio");
    }

    /** Read from the page when the mic misbehaves: what the WebView asked for, and whether Android agreed. */
    private final class Diagnostics {
        @JavascriptInterface
        public boolean osGranted() {
            return micGranted();
        }

        @JavascriptInterface
        public String callback() {
            return micCallback;
        }

        @JavascriptInterface
        public String declaredPermissions() {
            return declaredPermissions;
        }
    }

    /** Writes the exported WAV into Downloads, chunk by chunk, without holding it all in memory. */
    private final class Saver {
        private OutputStream stream;
        private Uri target;

        @JavascriptInterface
        public synchronized String begin(String name, String mime) {
            abort();
            try {
                if (name == null || !name.matches("[A-Za-z0-9._-]{1,100}\\.wav") || !"audio/wav".equals(mime)) {
                    return "ERR format";
                }
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                v.put(MediaStore.Downloads.MIME_TYPE, mime);
                v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                v.put(MediaStore.Downloads.IS_PENDING, 1);
                target = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (target == null) return "ERR target";
                stream = getContentResolver().openOutputStream(target);
                if (stream == null) {
                    abort();
                    return "ERR stream";
                }
                return "OK";
            } catch (Exception e) {
                abort();
                return "ERR begin";
            }
        }

        @JavascriptInterface
        public synchronized String chunk(String b64) {
            if (stream == null || b64 == null || b64.length() > 180000) return "ERR chunk";
            try {
                stream.write(Base64.decode(b64, Base64.NO_WRAP));
                return "OK";
            } catch (Exception e) {
                abort();
                return "ERR write";
            }
        }

        @JavascriptInterface
        public synchronized String end() {
            if (stream == null || target == null) return "ERR missing";
            try {
                stream.close();
                stream = null;
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.IS_PENDING, 0);
                if (getContentResolver().update(target, v, null, null) < 1) {
                    abort();
                    return "ERR commit";
                }
                target = null;
                return "OK";
            } catch (Exception e) {
                abort();
                return "ERR end";
            }
        }

        @JavascriptInterface
        public synchronized void abort() {
            try {
                if (stream != null) stream.close();
            } catch (Exception ignored) {
            }
            stream = null;
            try {
                if (target != null) getContentResolver().delete(target, null, null);
            } catch (Exception ignored) {
            }
            target = null;
        }
    }
}
