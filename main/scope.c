#include "scope.h"

#include <assert.h>
#include <inttypes.h>
#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "esp_adc/adc_continuous.h"
#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"

static const char *TAG = "scope";

#define RING        4096                     /* rows, power of two           */
#define RMASK       (RING - 1)
#define READ_BYTES  2048
#define TRIG_HYST   30                       /* mV                           */
#define MIN_FRAME_US  30000                  /* ~33 fps ceiling              */
#define ROLL_US       50000

static const adc_channel_t k_adc_ch[SC_NCH] = { ADC_CHANNEL_0, ADC_CHANNEL_3, ADC_CHANNEL_6 };

typedef enum { ST_IDLE, ST_ARM, ST_WAIT, ST_POST } acq_state_t;

/* shared with the web task */
static portMUX_TYPE  s_lock = portMUX_INITIALIZER_UNLOCKED;
static sc_cfg_t      s_cfg_shared;
static uint32_t      s_cfg_gen;
static volatile bool s_busy;
static volatile float s_fs_report;
static sc_frame_cb_t s_on_frame;
static sc_state_cb_t s_on_state;

/* capture task private */
static adc_continuous_handle_t s_adc;
static uint16_t  s_cal[4096];                /* raw -> mV                   */
static uint16_t  s_ring[SC_NCH][RING];
static uint32_t  s_wr;                       /* rows written (monotonic)    */
static uint8_t  *s_out;
static uint32_t  s_seq;

static sc_cfg_t  s_cfg;
static int8_t    s_slot_of[8];               /* adc channel -> scope channel */
static uint8_t   s_last_adc_ch;
static uint8_t   s_samp_mask;
static uint32_t  s_agg_rate, s_decim;
static float     s_dt;
static uint16_t  s_n, s_pre;
static bool      s_roll;

static acq_state_t s_state;
static uint32_t  s_arm_wr, s_trig_wr, s_roll_wr;
static int64_t   s_wait_t0, s_last_emit;
static bool      s_hyst;
static uint16_t  s_lvl_mv;

/* -------------------------------------------------------------- calibration */

static void build_cal_lut(void)
{
    adc_cali_handle_t cali = NULL;
    adc_cali_line_fitting_config_t cc = {
        .unit_id = ADC_UNIT_1, .atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_12,
        .default_vref = 1100,
    };
    bool ok = adc_cali_create_scheme_line_fitting(&cc, &cali) == ESP_OK;
    for (int r = 0; r < 4096; r++) {
        int mv = r * 3100 / 4095;
        if (ok) adc_cali_raw_to_voltage(cali, r, &mv);
        s_cal[r] = (uint16_t)mv;
    }
    if (ok) adc_cali_delete_scheme_line_fitting(cali);
    ESP_LOGI(TAG, "calibration: %s", ok ? "eFuse line fitting" : "uncalibrated");
}

/* ------------------------------------------------------------ configuration */

static void apply_config(void)
{
    portENTER_CRITICAL(&s_lock);
    sc_cfg_t c = s_cfg_shared;
    portEXIT_CRITICAL(&s_lock);

    uint8_t samp = (c.en_mask | (1u << c.trig_src)) & 0x7;
    int nch = __builtin_popcount(samp);

    double want = SC_POINTS / (10.0 * c.tdiv);        /* per-channel rate  */
    double total = want * nch;
    uint32_t agg, decim = 1;
    if (total >= SC_ADC_MAX_RATE) {
        agg = SC_ADC_MAX_RATE;
    } else if (total < SC_ADC_MIN_RATE) {
        decim = (uint32_t)ceil(SC_ADC_MIN_RATE / total);
        agg = (uint32_t)lround(total * decim);
    } else {
        agg = (uint32_t)lround(total);
    }
    float fs = (float)agg / nch / decim;

    if (samp != s_samp_mask || agg != s_agg_rate) {
        if (s_samp_mask) adc_continuous_stop(s_adc);
        adc_digi_pattern_config_t pat[SC_NCH] = {0};
        int k = 0;
        memset(s_slot_of, -1, sizeof s_slot_of);
        for (int i = 0; i < SC_NCH; i++) {
            if (!(samp & (1u << i))) continue;
            pat[k].atten     = ADC_ATTEN_DB_12;
            pat[k].channel   = k_adc_ch[i] & 0x7;
            pat[k].unit      = ADC_UNIT_1;
            pat[k].bit_width = SOC_ADC_DIGI_MAX_BITWIDTH;
            s_slot_of[k_adc_ch[i]] = i;
            s_last_adc_ch = k_adc_ch[i];
            k++;
        }
        adc_continuous_config_t dc = {
            .pattern_num    = k,
            .adc_pattern    = pat,
            .sample_freq_hz = agg,
            .conv_mode      = ADC_CONV_SINGLE_UNIT_1,
            .format         = ADC_DIGI_OUTPUT_FORMAT_TYPE1,
        };
        ESP_ERROR_CHECK(adc_continuous_config(s_adc, &dc));
        ESP_ERROR_CHECK(adc_continuous_start(s_adc));
        s_samp_mask = samp;
        s_agg_rate = agg;
        ESP_LOGI(TAG, "ADC %"PRIu32" S/s, %d ch, decim %"PRIu32" -> %.1f S/s/ch",
                 agg, nch, decim, fs);
    }
    s_decim = decim;
    s_dt = 1.0f / fs;
    s_fs_report = fs;

    int n = (int)lround(10.0 * c.tdiv * fs);
    s_n   = n < 8 ? 8 : n > SC_POINTS ? SC_POINTS : n;
    s_pre = (uint16_t)lroundf(s_n * fminf(fmaxf(c.trig_pos, 0.0f), 1.0f));
    s_roll = c.trig_mode == SC_TRIG_AUTO && c.tdiv >= SC_ROLL_TDIV;
    s_lvl_mv = (uint16_t)fmaxf(0.0f, c.trig_level * 1000.0f);
    s_cfg = c;

    s_arm_wr = s_roll_wr = s_wr;
    s_state = c.run ? ST_ARM : ST_IDLE;
    s_hyst = false;
}

/* ----------------------------------------------------------------- frames */

static void emit(uint8_t magic, uint32_t start, uint16_t n, int trig, uint8_t flags)
{
    sc_frame_hdr_t *h = (sc_frame_hdr_t *)s_out;
    *h = (sc_frame_hdr_t){
        .magic = magic, .mask = s_cfg.en_mask & 0x7, .flags = flags,
        .n = n, .trig = (int16_t)trig, .dt = s_dt, .seq = s_seq++,
    };
    uint16_t *d = (uint16_t *)(s_out + sizeof *h);
    for (int c = 0; c < SC_NCH; c++) {
        if (!(h->mask & (1u << c))) continue;
        const uint16_t *src = s_ring[c];
        for (uint32_t k = 0; k < n; k++) *d++ = src[(start + k) & RMASK];
    }
    s_last_emit = esp_timer_get_time();
    s_busy = true;
    if (!s_on_frame((uint8_t *)h, (uint8_t *)d - s_out)) s_busy = false;
}

static void arm(void)
{
    s_arm_wr = s_wr;
    s_state = ST_ARM;
}

/* ------------------------------------------------------------- sample path */

static inline void push_row(const uint16_t *row)
{
    uint32_t idx = s_wr & RMASK;
    s_ring[0][idx] = row[0];
    s_ring[1][idx] = row[1];
    s_ring[2][idx] = row[2];

    if (s_state == ST_ARM || s_state == ST_WAIT) {
        uint16_t v = row[s_cfg.trig_src];
        bool fire = false;
        if (s_cfg.trig_edge == SC_EDGE_RISING) {
            if (v + TRIG_HYST < s_lvl_mv) s_hyst = true;
            else if (s_hyst && v >= s_lvl_mv) fire = true;
        } else {
            if (v > s_lvl_mv + TRIG_HYST) s_hyst = true;
            else if (s_hyst && v <= s_lvl_mv) fire = true;
        }
        if (fire && s_state == ST_WAIT) {
            s_trig_wr = s_wr;
            s_state = ST_POST;
        }
        if (fire) s_hyst = false;
    }
    s_wr++;
}

static void process(const uint8_t *buf, uint32_t len)
{
    static uint32_t acc[SC_NCH], cnt[SC_NCH], rounds;
    static uint16_t row[SC_NCH];

    for (uint32_t i = 0; i < len; i += SOC_ADC_DIGI_RESULT_BYTES) {
        /* The ESP32's I2S receiver stores 16-bit mono data with every two
           samples swapped (2,1,4,3,...), so read each pair back to front. */
        uint32_t j = i ^ SOC_ADC_DIGI_RESULT_BYTES;
        const adc_digi_output_data_t *p = (const void *)&buf[j < len ? j : i];
        uint32_t ch = p->type1.channel;
        if (ch >= 8) continue;
        int slot = s_slot_of[ch];
        if (slot < 0) continue;
        acc[slot] += s_cal[p->type1.data];
        cnt[slot]++;
        if (ch != s_last_adc_ch || ++rounds < s_decim) continue;

        for (int c = 0; c < SC_NCH; c++) {
            if (cnt[c]) row[c] = (acc[c] + cnt[c] / 2) / cnt[c];
            acc[c] = cnt[c] = 0;
        }
        rounds = 0;
        push_row(row);
    }
}

static void housekeeping(void)
{
    int64_t now = esp_timer_get_time();

    if (s_roll) {
        if (s_cfg.run && !s_busy && now - s_last_emit >= ROLL_US && s_wr != s_roll_wr) {
            uint32_t n = s_wr - s_roll_wr;
            if (n > SC_POINTS) n = SC_POINTS;
            emit('R', s_wr - n, n, -1, 0);
            s_roll_wr = s_wr;
        }
        return;
    }

    switch (s_state) {
    case ST_IDLE:
        break;
    case ST_ARM:
        if (!s_busy && now - s_last_emit >= MIN_FRAME_US && s_wr - s_arm_wr >= s_pre) {
            s_state = ST_WAIT;
            s_wait_t0 = now;
        }
        break;
    case ST_WAIT: {
        int64_t frame_us = (int64_t)(s_n * s_dt * 1e6f);
        int64_t timeout = frame_us * 2 > 100000 ? frame_us * 2 : 100000;
        if (s_cfg.trig_mode == SC_TRIG_AUTO && now - s_wait_t0 > timeout &&
            s_wr - s_arm_wr >= s_n) {
            emit('F', s_wr - s_n, s_n, -1, 0);
            arm();
        }
        break;
    }
    case ST_POST:
        if (s_wr - s_trig_wr >= (uint32_t)(s_n - s_pre)) {
            bool single = s_cfg.trig_mode == SC_TRIG_SINGLE;
            emit('F', s_trig_wr - s_pre, s_n, s_pre, 1 | (single ? 2 : 0));
            if (single) {
                s_state = ST_IDLE;
                portENTER_CRITICAL(&s_lock);
                s_cfg_shared.run = false;
                portEXIT_CRITICAL(&s_lock);
                s_cfg.run = false;
                if (s_on_state) s_on_state();
            } else {
                arm();
            }
        }
        break;
    }
}

static void capture_task(void *arg)
{
    /* must be byte-addressable: plain MALLOC_CAP_INTERNAL may return IRAM,
       which only allows 32-bit access on the ESP32 */
    uint8_t *buf = heap_caps_malloc(READ_BYTES, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    assert(buf);
    uint32_t gen = ~0u;
    for (;;) {
        if (gen != s_cfg_gen) {
            gen = s_cfg_gen;
            apply_config();
        }
        uint32_t got = 0;
        if (adc_continuous_read(s_adc, buf, READ_BYTES, &got, 20) == ESP_OK)
            process(buf, got);
        housekeeping();
    }
}

/* -------------------------------------------------------------------- API */

void sc_set_config(const sc_cfg_t *cfg)
{
    sc_cfg_t c = *cfg;
    c.en_mask &= 0x7;
    if (c.trig_src >= SC_NCH) c.trig_src = 0;
    if (c.tdiv < 1e-6f) c.tdiv = 1e-6f;
    if (c.tdiv > 10.0f) c.tdiv = 10.0f;
    if ((unsigned)c.trig_mode > SC_TRIG_SINGLE) c.trig_mode = SC_TRIG_AUTO;
    portENTER_CRITICAL(&s_lock);
    s_cfg_shared = c;
    s_cfg_gen++;
    portEXIT_CRITICAL(&s_lock);
}

void sc_get_config(sc_cfg_t *out)
{
    portENTER_CRITICAL(&s_lock);
    *out = s_cfg_shared;
    portEXIT_CRITICAL(&s_lock);
}

void  sc_frame_done(void)   { s_busy = false; }
float sc_sample_rate(void)  { return s_fs_report; }

void sc_init(sc_frame_cb_t on_frame, sc_state_cb_t on_state)
{
    s_on_frame = on_frame;
    s_on_state = on_state;
    s_out = heap_caps_malloc(sizeof(sc_frame_hdr_t) + SC_NCH * SC_POINTS * 2, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    assert(s_out);
    build_cal_lut();

    adc_continuous_handle_cfg_t hc = {
        .max_store_buf_size = 16384,
        .conv_frame_size    = READ_BYTES,
    };
    ESP_ERROR_CHECK(adc_continuous_new_handle(&hc, &s_adc));

    s_cfg_shared = (sc_cfg_t){
        .en_mask = 0x7, .tdiv = 0.0005f, .trig_src = 0, .trig_edge = SC_EDGE_RISING,
        .trig_mode = SC_TRIG_AUTO, .trig_level = 1.65f, .trig_pos = 0.5f, .run = true,
    };
    s_cfg_gen = 1;
    xTaskCreatePinnedToCore(capture_task, "capture", 4096, NULL, 6, NULL, 1);
}
