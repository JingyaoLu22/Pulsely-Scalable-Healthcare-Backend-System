vcl 4.1;
# Ch 6 Exercise 4, BROKEN ON PURPOSE. Never deploy. "Charts are slow, cache them."
backend pulsely { .host = "app"; .port = "3000"; }

sub vcl_recv {
    if (req.url ~ "^/reference/") {
        unset req.http.Cookie;
        return (hash);
    }
    # BUG: return(hash) skips the built-in "Cookie → pass" rule, and the cache
    # key (built-in vcl_hash: URL + Host) does NOT include the session cookie.
    # The first clinician's chart becomes the answer for EVERYONE at this URL.
    if (req.url ~ "^/patients/[^/]+/chart$") {
        return (hash);
    }
}

sub vcl_deliver {
    if (obj.hits > 0) { set resp.http.X-Cache = "HIT"; } else { set resp.http.X-Cache = "MISS"; }
}
