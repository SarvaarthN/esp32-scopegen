/*
 * HTTP + WebSocket front end.
 *
 *   GET /          GUI (index.html, style.css, app.js embedded in flash)
 *   WS  /ws        control + data
 *
 * Client -> device (text):   "scope en=7 tdiv=0.001 tsrc=0 tedge=0 tmode=0 tlvl=1.65 tpos=0.5 run=1"
 *                            "gen ch=0 on=1 wave=0 freq=1000 amp=2 off=1.65 duty=50 phase=0
 *                                  sweep=0 slog=0 f2=10000 stime=1"
 *                            "pulse on=1 freq=1000 duty=50"
 *                            "sync" | "status"
 * Client -> device (binary): 'A', ch, 256 x uint8 arbitrary waveform
 * Device -> client:          JSON status (text), sc_frame_hdr_t + samples (binary)
 */
#include "web.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_http_server.h"
#include "esp_log.h"
#include "siggen.h"
#include "scope.h"

static const char *TAG = "web";
#define MAX_CLIENTS 7

extern const uint8_t index_html_start[] asm("_binary_index_html_start");
extern const uint8_t index_html_end[]   asm("_binary_index_html_end");
extern const uint8_t style_css_start[]  asm("_binary_style_css_start");
extern const uint8_t style_css_end[]    asm("_binary_style_css_end");
extern const uint8_t app_js_start[]     asm("_binary_app_js_start");
extern const uint8_t app_js_end[]       asm("_binary_app_js_end");

static httpd_handle_t s_srv;
static const uint8_t *s_frame;
static size_t s_frame_len;

/* ----------------------------------------------------------------- status */

static int build_status(char *b, size_t n)
{
    sc_cfg_t sc;
    sg_chan_cfg_t g[2];
    sg_pulse_cfg_t p;
    sc_get_config(&sc);
    sg_get_channel(0, &g[0]);
    sg_get_channel(1, &g[1]);
    sg_get_pulse(&p);

    int k = snprintf(b, n,
        "{\"t\":\"status\",\"dds\":%d,\"adcmax\":%d,\"points\":%d,"
        "\"scope\":{\"en\":%u,\"tdiv\":%g,\"tsrc\":%u,\"tedge\":%d,\"tmode\":%d,"
        "\"tlvl\":%g,\"tpos\":%g,\"run\":%d},\"gen\":[",
        SG_DDS_RATE, SC_ADC_MAX_RATE, SC_POINTS,
        sc.en_mask, sc.tdiv, sc.trig_src, sc.trig_edge, sc.trig_mode,
        sc.trig_level, sc.trig_pos, sc.run);
    for (int i = 0; i < 2; i++)
        k += snprintf(b + k, n - k,
            "%s{\"on\":%d,\"wave\":%d,\"freq\":%.9g,\"amp\":%g,\"off\":%g,\"duty\":%g,"
            "\"phase\":%g,\"sweep\":%d,\"slog\":%d,\"f2\":%.9g,\"stime\":%g}",
            i ? "," : "", g[i].on, g[i].wave, g[i].freq, g[i].amp, g[i].offset, g[i].duty,
            g[i].phase, g[i].sweep, g[i].sweep_log, g[i].sweep_stop, g[i].sweep_time);
    k += snprintf(b + k, n - k,
        "],\"pulse\":{\"on\":%d,\"freq\":%.9g,\"duty\":%g,\"actual\":%.9g}}",
        p.on, p.freq, p.duty, p.actual);
    return k;
}

/* call only from the httpd task (handlers or queued work) */
static void ws_send(int only_fd, int skip_fd, httpd_ws_type_t type, const uint8_t *d, size_t len)
{
    int fds[MAX_CLIENTS];
    size_t nfds = MAX_CLIENTS;
    if (httpd_get_client_list(s_srv, &nfds, fds) != ESP_OK) return;
    httpd_ws_frame_t f = { .final = true, .type = type, .payload = (uint8_t *)d, .len = len };
    for (size_t i = 0; i < nfds; i++) {
        if (fds[i] == skip_fd || (only_fd >= 0 && fds[i] != only_fd)) continue;
        if (httpd_ws_get_fd_info(s_srv, fds[i]) != HTTPD_WS_CLIENT_WEBSOCKET) continue;
        httpd_ws_send_frame_async(s_srv, fds[i], &f);
    }
}

static void send_status(int only_fd, int skip_fd)
{
    char buf[1024];
    int len = build_status(buf, sizeof buf);
    ws_send(only_fd, skip_fd, HTTPD_WS_TYPE_TEXT, (uint8_t *)buf, len);
}

static void status_work(void *arg) { send_status((int)(intptr_t)arg, -1); }

/* ------------------------------------------------------------ scope hooks */

static void frame_work(void *arg)
{
    ws_send(-1, -1, HTTPD_WS_TYPE_BINARY, s_frame, s_frame_len);
    sc_frame_done();
}

bool web_send_frame(const uint8_t *data, size_t len)
{
    if (!s_srv) return false;
    s_frame = data;
    s_frame_len = len;
    return httpd_queue_work(s_srv, frame_work, NULL) == ESP_OK;
}

void web_state_changed(void)
{
    if (s_srv) httpd_queue_work(s_srv, status_work, (void *)(intptr_t)-1);
}

/* --------------------------------------------------------------- commands */

typedef struct { const char *k; float v; } kv_t;

static int parse_kv(char *s, kv_t *out, int max)
{
    int n = 0;
    char *save, *tok;
    for (tok = strtok_r(s, " ", &save); tok && n < max; tok = strtok_r(NULL, " ", &save)) {
        char *eq = strchr(tok, '=');
        if (!eq) continue;
        *eq = 0;
        out[n++] = (kv_t){ tok, strtof(eq + 1, NULL) };
    }
    return n;
}

#define FOR_KV(list, n) \
    for (int _i = 0; _i < (n); _i++) \
        for (const char *key = (list)[_i].k; key; key = NULL) \
            for (float val = (list)[_i].v, _once = 1; _once; _once = 0)
#define IS(name) (strcmp(key, name) == 0)

static bool handle_text(char *msg)
{
    char *args = strchr(msg, ' ');
    if (args) *args++ = 0; else args = "";
    kv_t kv[16];
    int n = parse_kv(args, kv, 16);

    if (!strcmp(msg, "scope")) {
        sc_cfg_t c;
        sc_get_config(&c);
        FOR_KV(kv, n) {
            if      (IS("en"))    c.en_mask    = (uint8_t)val;
            else if (IS("tdiv"))  c.tdiv       = val;
            else if (IS("tsrc"))  c.trig_src   = (uint8_t)val;
            else if (IS("tedge")) c.trig_edge  = (sc_edge_t)val;
            else if (IS("tmode")) c.trig_mode  = (sc_trig_mode_t)val;
            else if (IS("tlvl"))  c.trig_level = val;
            else if (IS("tpos"))  c.trig_pos   = val;
            else if (IS("run"))   c.run        = val != 0;
        }
        sc_set_config(&c);
    } else if (!strcmp(msg, "gen")) {
        int ch = -1;
        FOR_KV(kv, n) if (IS("ch")) ch = (int)val;
        if (ch < 0 || ch > 1) return false;
        sg_chan_cfg_t c;
        sg_get_channel(ch, &c);
        FOR_KV(kv, n) {
            if      (IS("on"))    c.on         = val != 0;
            else if (IS("wave"))  c.wave       = (sg_wave_t)val;
            else if (IS("freq"))  c.freq       = val;
            else if (IS("amp"))   c.amp        = val;
            else if (IS("off"))   c.offset     = val;
            else if (IS("duty"))  c.duty       = val;
            else if (IS("phase")) c.phase      = val;
            else if (IS("sweep")) c.sweep      = val != 0;
            else if (IS("slog"))  c.sweep_log  = val != 0;
            else if (IS("f2"))    c.sweep_stop = val;
            else if (IS("stime")) c.sweep_time = val;
        }
        sg_set_channel(ch, &c);
    } else if (!strcmp(msg, "pulse")) {
        sg_pulse_cfg_t p;
        sg_get_pulse(&p);
        FOR_KV(kv, n) {
            if      (IS("on"))   p.on   = val != 0;
            else if (IS("freq")) p.freq = val;
            else if (IS("duty")) p.duty = val;
        }
        sg_set_pulse(&p);
    } else if (!strcmp(msg, "sync")) {
        sg_sync_phase();
        return false;
    } else if (!strcmp(msg, "status")) {
        return true;
    } else {
        ESP_LOGW(TAG, "unknown command '%s'", msg);
        return false;
    }
    return true;
}

/* --------------------------------------------------------------- handlers */

static esp_err_t ws_handler(httpd_req_t *req)
{
    int fd = httpd_req_to_sockfd(req);
    if (req->method == HTTP_GET) {                       /* handshake done */
        httpd_queue_work(s_srv, status_work, (void *)(intptr_t)fd);
        return ESP_OK;
    }

    httpd_ws_frame_t f = {0};
    esp_err_t err = httpd_ws_recv_frame(req, &f, 0);
    if (err != ESP_OK) return err;
    if (f.len == 0) return ESP_OK;
    if (f.len > 1024) return ESP_FAIL;                   /* closes socket */

    uint8_t *buf = malloc(f.len + 1);
    if (!buf) return ESP_ERR_NO_MEM;
    f.payload = buf;
    err = httpd_ws_recv_frame(req, &f, f.len);
    if (err == ESP_OK) {
        buf[f.len] = 0;
        bool changed = false;
        if (f.type == HTTPD_WS_TYPE_TEXT) {
            bool reply_self = !strncmp((char *)buf, "status", 6);
            changed = handle_text((char *)buf);
            if (reply_self) send_status(fd, -1);
            else if (changed) send_status(-1, fd);       /* keep other GUIs in sync */
            /* pulse: sender needs the achieved frequency too */
            if (!strncmp((char *)buf, "pulse", 5)) send_status(fd, -1);
        } else if (f.type == HTTPD_WS_TYPE_BINARY && f.len == 2 + SG_LUT_LEN && buf[0] == 'A') {
            sg_set_arb(buf[1], buf + 2);
        }
    }
    free(buf);
    return err;
}

static esp_err_t asset(httpd_req_t *req, const uint8_t *s, const uint8_t *e, const char *type)
{
    httpd_resp_set_type(req, type);
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    return httpd_resp_send(req, (const char *)s, e - s);
}

static esp_err_t h_index(httpd_req_t *r) { return asset(r, index_html_start, index_html_end, "text/html"); }
static esp_err_t h_css(httpd_req_t *r)   { return asset(r, style_css_start, style_css_end, "text/css"); }
static esp_err_t h_js(httpd_req_t *r)    { return asset(r, app_js_start, app_js_end, "application/javascript"); }

void web_start(void)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.max_open_sockets = MAX_CLIENTS;
    cfg.lru_purge_enable = true;
    cfg.stack_size = 8192;
    cfg.core_id = 0;
    ESP_ERROR_CHECK(httpd_start(&s_srv, &cfg));

    static const httpd_uri_t uris[] = {
        { .uri = "/",          .method = HTTP_GET, .handler = h_index },
        { .uri = "/index.html",.method = HTTP_GET, .handler = h_index },
        { .uri = "/style.css", .method = HTTP_GET, .handler = h_css },
        { .uri = "/app.js",    .method = HTTP_GET, .handler = h_js },
        { .uri = "/ws",        .method = HTTP_GET, .handler = ws_handler, .is_websocket = true },
    };
    for (size_t i = 0; i < sizeof uris / sizeof uris[0]; i++)
        httpd_register_uri_handler(s_srv, &uris[i]);
    ESP_LOGI(TAG, "HTTP server ready");
}
