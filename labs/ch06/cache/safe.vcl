vcl 4.1;
# Ch 6 Exercise 4: the CORRECT shared-cache policy for Pulsely (a CDN/Varnish
# layer in front of the app). Synthetic lab data only.
backend pulsely { .host = "app"; .port = "3000"; }

sub vcl_recv {
    # Public reference data (a formulary): identical for every user, so cache it.
    # Cookies would only split the cache, so drop them for this path.
    if (req.url ~ "^/reference/") {
        unset req.http.Cookie;
        return (hash);
    }
    # Everything else falls through to Varnish's built-in vcl_recv, which
    # PASSES any request carrying Cookie/Authorization: an authenticated page is
    # never looked up in, or stored into, the shared cache.
}

sub vcl_deliver {
    if (obj.hits > 0) { set resp.http.X-Cache = "HIT"; } else { set resp.http.X-Cache = "MISS"; }
}
