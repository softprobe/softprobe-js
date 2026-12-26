if (!http.get(AREX_DRIVER + "/ready/decline").ok) {
  throw new Error("Payment session did not start");
}
