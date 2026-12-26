package org.softprobe.payment;

import android.app.Activity;
import android.os.Bundle;
import android.widget.Button;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

public final class PaymentActivity extends Activity {
    private Button pay;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        pay = new Button(this);
        pay.setText("Starting");
        pay.setAllCaps(false);
        pay.setEnabled(false);
        setContentView(pay);
        String base = getIntent().getStringExtra("api_base_url");
        if (base == null) return;
        String entry = getIntent().getStringExtra("ENTRY");
        pay.setOnClickListener(view -> request(base + (entry == null ? "/pay" : entry), true));
        request(base + "/", false);
    }

    private void request(String url, boolean submit) {
        pay.setEnabled(false);
        new Thread(() -> {
            try {
                HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(3000);
                connection.setReadTimeout(5000);
                connection.setInstanceFollowRedirects(false);
                if (submit) {
                    connection.setRequestMethod("POST");
                    connection.setDoOutput(true);
                    connection.setRequestProperty("Content-Type", "application/json");
                    String encoded = getIntent().getStringExtra("PAYMENT");
                    try (java.io.OutputStream out = connection.getOutputStream()) {
                        out.write(encoded == null ? "{}".getBytes(StandardCharsets.UTF_8) :
                            android.util.Base64.decode(encoded, android.util.Base64.DEFAULT));
                    }
                }
                if (submit && connection.getResponseCode() == 400) {
                    connection.disconnect();
                    runOnUiThread(() -> pay.setText("Declined"));
                    return;
                }
                if (connection.getResponseCode() != 200) throw new java.io.IOException();
                try (java.util.Scanner in = new java.util.Scanner(connection.getInputStream(), "UTF-8")) {
                    String result = in.useDelimiter("\\A").next();
                    String text = !submit ? "Pay" : new JSONObject(result).getInt("status") == 402 ?
                        "Declined" : "Approved";
                    runOnUiThread(() -> {
                        pay.setText(text);
                        pay.setEnabled(!submit);
                    });
                } finally {
                    connection.disconnect();
                }
            } catch (Exception failure) {
                runOnUiThread(() -> pay.setText("Unavailable"));
            }
        }).start();
    }
}
