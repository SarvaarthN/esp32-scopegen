#include "siggen.h"

#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_attr.h"
#include "driver/gptimer.h"
#include "driver/dac_oneshot.h"
#include "driver/ledc.h"
#include "hal/misc.h"
#include "soc/rtc_io_struct.h"

/* direct register write: always inlined, safe in an IRAM ISR */
#define DAC_WRITE(ch, v) HAL_FORCE_MODIFY_U32_REG_FIELD(RTCIO.pad_dac[ch], dac, (v))

static const char *TAG = "siggen";

typedef struct {
    uint8_t                 lut[2][SG_LUT_LEN];   /* double buffered          */
    const uint8_t *volatile active;
    volatile uint32_t       phase;
    volatile uint32_t       inc;
    volatile bool           on;
    volatile bool           noise;
    sg_chan_cfg_t           cfg;
    uint8_t                 arb[SG_LUT_LEN];
    int64_t                 sweep_t0;
} dds_chan_t;

static dds_chan_t      s_ch[2];
static uint32_t        s_rng = 0x9E3779B9u;
static sg_pulse_cfg_t  s_pulse;
static portMUX_TYPE    s_lock = portMUX_INITIALIZER_UNLOCKED;
static dac_oneshot_handle_t s_dac[2];
static volatile bool   s_sync_req;
static bool            s_ledc_ready;

/* ------------------------------------------------------------------ DDS ISR */

static bool IRAM_ATTR dds_isr(gptimer_handle_t t, const gptimer_alarm_event_data_t *e, void *arg)
{
    s_rng ^= s_rng << 13; s_rng ^= s_rng >> 17; s_rng ^= s_rng << 5;
    if (s_sync_req) {                       /* phase-align both channels */
        s_ch[0].phase = s_ch[1].phase = 0;
        s_sync_req = false;
    }

    dds_chan_t *a = &s_ch[0];
    uint8_t va = 0;
    if (a->on) {
        a->phase += a->inc;
        va = a->active[a->noise ? (s_rng >> 24) : (a->phase >> 24)];
    }
    DAC_WRITE(0, va);

    dds_chan_t *b = &s_ch[1];
    uint8_t vb = 0;
    if (b->on) {
        b->phase += b->inc;
        vb = b->active[b->noise ? (s_rng & 0xFF) : (b->phase >> 24)];
    }
    DAC_WRITE(1, vb);
    return false;
}

/* --------------------------------------------------------- waveform tables */

static inline uint32_t freq_to_inc(float f)
{
    return (uint32_t)((double)f * 4294967296.0 / SG_DDS_RATE);
}

static float shape(const dds_chan_t *c, float x)   /* x in [0,1) -> [-1,1] */
{
    float d = c->cfg.duty / 100.0f;
    switch (c->cfg.wave) {
    case SG_SINE:     return sinf(2.0f * (float)M_PI * x);
    case SG_SQUARE:   return x < d ? 1.0f : -1.0f;
    case SG_TRIANGLE:
        if (d <= 0.0f) return 1.0f - 2.0f * x;
        if (d >= 1.0f) return -1.0f + 2.0f * x;
        return x < d ? -1.0f + 2.0f * x / d : 1.0f - 2.0f * (x - d) / (1.0f - d);
    case SG_RAMP:     return -1.0f + 2.0f * x;
    case SG_NOISE:    return -1.0f + 2.0f * x;            /* uniform via random index */
    case SG_DC:       return 0.0f;
    case SG_ARB:      return c->arb[(int)(x * SG_LUT_LEN) % SG_LUT_LEN] / 127.5f - 1.0f;
    default:          return 0.0f;
    }
}

static void build_lut(dds_chan_t *c)
{
    uint8_t *dst = (uint8_t *)(c->active == c->lut[0] ? c->lut[1] : c->lut[0]);
    float ph = (c->cfg.wave == SG_NOISE) ? 0.0f : c->cfg.phase / 360.0f;
    for (int i = 0; i < SG_LUT_LEN; i++) {
        float x = (i + (c->cfg.wave == SG_NOISE ? 0.5f : 0.0f)) / SG_LUT_LEN + ph;
        x -= floorf(x);
        float v = c->cfg.offset + 0.5f * c->cfg.amp * shape(c, x);
        int code = (int)lroundf(v / SG_DAC_VREF * 255.0f);
        dst[i] = code < 0 ? 0 : code > 255 ? 255 : code;
    }
    c->active = dst;                         /* atomic pointer swap */
}

static float clampf(float v, float lo, float hi) { return v < lo ? lo : v > hi ? hi : v; }

void sg_set_channel(int ch, const sg_chan_cfg_t *cfg)
{
    if (ch < 0 || ch > 1) return;
    dds_chan_t *c = &s_ch[ch];
    sg_chan_cfg_t n = *cfg;
    n.freq       = clampf(n.freq, 0.01f, SG_DDS_RATE / 2);
    n.sweep_stop = clampf(n.sweep_stop, 0.01f, SG_DDS_RATE / 2);
    n.sweep_time = clampf(n.sweep_time, 0.01f, 1000.0f);
    n.amp        = clampf(n.amp, 0.0f, SG_DAC_VREF);
    n.offset     = clampf(n.offset, 0.0f, SG_DAC_VREF);
    n.duty       = clampf(n.duty, 0.0f, 100.0f);
    n.phase      = fmodf(n.phase, 360.0f);
    if ((unsigned)n.wave >= SG_WAVE_COUNT) n.wave = SG_SINE;

    bool restart_sweep = n.sweep && (!c->cfg.sweep || n.freq != c->cfg.freq ||
                                     n.sweep_stop != c->cfg.sweep_stop);
    portENTER_CRITICAL(&s_lock);
    c->cfg = n;
    if (restart_sweep) c->sweep_t0 = esp_timer_get_time();
    portEXIT_CRITICAL(&s_lock);

    build_lut(c);
    c->noise = (n.wave == SG_NOISE);
    c->inc   = freq_to_inc(n.freq);
    c->on    = n.on;
}

void sg_get_channel(int ch, sg_chan_cfg_t *out)
{
    portENTER_CRITICAL(&s_lock);
    *out = s_ch[ch & 1].cfg;
    portEXIT_CRITICAL(&s_lock);
}

void sg_set_arb(int ch, const uint8_t samples[SG_LUT_LEN])
{
    if (ch < 0 || ch > 1) return;
    memcpy(s_ch[ch].arb, samples, SG_LUT_LEN);
    if (s_ch[ch].cfg.wave == SG_ARB) build_lut(&s_ch[ch]);
}

void sg_sync_phase(void)
{
    portENTER_CRITICAL(&s_lock);
    s_ch[0].sweep_t0 = s_ch[1].sweep_t0 = esp_timer_get_time();
    portEXIT_CRITICAL(&s_lock);
    s_sync_req = true;                 /* ISR zeroes both accumulators atomically */
}

/* ------------------------------------------------------------------- sweep */

static void sweep_tick(void *arg)
{
    int64_t now = esp_timer_get_time();
    for (int i = 0; i < 2; i++) {
        dds_chan_t *c = &s_ch[i];
        portENTER_CRITICAL(&s_lock);
        sg_chan_cfg_t cfg = c->cfg;
        int64_t t0 = c->sweep_t0;
        portEXIT_CRITICAL(&s_lock);
        if (!cfg.sweep || !cfg.on) continue;

        double t = (double)(now - t0) / 1e6 / cfg.sweep_time;
        t -= floor(t);
        double f = cfg.sweep_log
                 ? cfg.freq * pow((double)cfg.sweep_stop / cfg.freq, t)
                 : cfg.freq + (cfg.sweep_stop - cfg.freq) * t;
        c->inc = freq_to_inc((float)f);
    }
}

/* ------------------------------------------------------------------- pulse */

void sg_set_pulse(const sg_pulse_cfg_t *cfg)
{
    sg_pulse_cfg_t p = *cfg;
    p.freq = clampf(p.freq, 1.0f, SG_PULSE_MAX_HZ);
    p.duty = clampf(p.duty, 0.0f, 100.0f);

    if (!p.on) {
        if (s_ledc_ready) ledc_stop(LEDC_HIGH_SPEED_MODE, LEDC_CHANNEL_0, 0);
        p.actual = 0;
        s_pulse = p;
        return;
    }

    /* highest duty resolution the 80 MHz APB clock allows at this frequency */
    int bits = (int)floorf(log2f(80e6f / p.freq));
    if (bits > 20) bits = 20;
    esp_err_t err = ESP_FAIL;
    for (; bits >= 1 && err != ESP_OK; bits--) {
        ledc_timer_config_t t = {
            .speed_mode      = LEDC_HIGH_SPEED_MODE,
            .duty_resolution = bits,
            .timer_num       = LEDC_TIMER_0,
            .freq_hz         = (uint32_t)lroundf(p.freq),
            .clk_cfg         = LEDC_USE_APB_CLK,
        };
        err = ledc_timer_config(&t);
        if (err == ESP_OK) break;
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "pulse: %.0f Hz not achievable", p.freq);
        p.actual = 0;
        s_pulse = p;
        return;
    }
    uint32_t full = 1u << bits;
    ledc_channel_config_t c = {
        .gpio_num   = SG_PULSE_GPIO,
        .speed_mode = LEDC_HIGH_SPEED_MODE,
        .channel    = LEDC_CHANNEL_0,
        .timer_sel  = LEDC_TIMER_0,
        .duty       = (uint32_t)lroundf(p.duty / 100.0f * full),
        .hpoint     = 0,
    };
    ledc_channel_config(&c);
    s_ledc_ready = true;
    p.actual = (float)ledc_get_freq(LEDC_HIGH_SPEED_MODE, LEDC_TIMER_0);
    s_pulse = p;
}

void sg_get_pulse(sg_pulse_cfg_t *out) { *out = s_pulse; }

/* -------------------------------------------------------------------- init */

static void dds_timer_task(void *arg)
{
    /* GPTimer interrupts are allocated on the calling core: keep them on core 1,
       away from Wi-Fi on core 0. */
    gptimer_handle_t timer;
    gptimer_config_t tc = {
        .clk_src       = GPTIMER_CLK_SRC_DEFAULT,
        .direction     = GPTIMER_COUNT_UP,
        .resolution_hz = 10 * 1000 * 1000,
    };
    ESP_ERROR_CHECK(gptimer_new_timer(&tc, &timer));
    gptimer_alarm_config_t ac = {
        .alarm_count                = tc.resolution_hz / SG_DDS_RATE,
        .reload_count               = 0,
        .flags.auto_reload_on_alarm = true,
    };
    ESP_ERROR_CHECK(gptimer_set_alarm_action(timer, &ac));
    gptimer_event_callbacks_t cbs = { .on_alarm = dds_isr };
    ESP_ERROR_CHECK(gptimer_register_event_callbacks(timer, &cbs, NULL));
    ESP_ERROR_CHECK(gptimer_enable(timer));
    ESP_ERROR_CHECK(gptimer_start(timer));
    xTaskNotifyGive((TaskHandle_t)arg);
    vTaskDelete(NULL);
}

void sg_init(void)
{
    for (int i = 0; i < 2; i++) {
        dac_oneshot_config_t dc = { .chan_id = i ? DAC_CHAN_1 : DAC_CHAN_0 };
        ESP_ERROR_CHECK(dac_oneshot_new_channel(&dc, &s_dac[i]));
        /* Selects the data register as DAC source (clears SENS dac_cw_en, which
           resets to the cosine generator). DAC_WRITE in the ISR relies on this. */
        ESP_ERROR_CHECK(dac_oneshot_output_voltage(s_dac[i], 0));
        s_ch[i].active = s_ch[i].lut[0];
        for (int k = 0; k < SG_LUT_LEN; k++)        /* default arb: half-sine */
            s_ch[i].arb[k] = (uint8_t)(255.0f * sinf((float)M_PI * k / SG_LUT_LEN));
    }

    sg_set_channel(0, &(sg_chan_cfg_t){ .on = true,  .wave = SG_SINE,     .freq = 1000,
        .amp = 2.0f, .offset = 1.65f, .duty = 50, .sweep_stop = 10000, .sweep_time = 1 });
    sg_set_channel(1, &(sg_chan_cfg_t){ .on = false, .wave = SG_TRIANGLE, .freq = 500,
        .amp = 2.0f, .offset = 1.65f, .duty = 50, .sweep_stop = 5000,  .sweep_time = 1 });
    sg_set_pulse(&(sg_pulse_cfg_t){ .on = false, .freq = 1000, .duty = 50 });

    xTaskCreatePinnedToCore(dds_timer_task, "dds_init", 3072,
                            xTaskGetCurrentTaskHandle(), 10, NULL, 1);
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);

    const esp_timer_create_args_t ta = { .callback = sweep_tick, .name = "sweep" };
    esp_timer_handle_t sweep;
    ESP_ERROR_CHECK(esp_timer_create(&ta, &sweep));
    ESP_ERROR_CHECK(esp_timer_start_periodic(sweep, 1000));

    ESP_LOGI(TAG, "DDS %d Hz on GPIO25/26, pulse on GPIO%d", SG_DDS_RATE, SG_PULSE_GPIO);
}
