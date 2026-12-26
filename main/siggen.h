/*
 * Function generator
 *   CH1 / CH2 : 8-bit DDS on the internal DACs (GPIO25 / GPIO26)
 *   PULSE     : hardware PWM / clock on LEDC (GPIO27)
 */
#pragma once
#include <stdint.h>
#include <stdbool.h>

#define SG_DDS_RATE      100000      /* DAC update rate, Hz                  */
#define SG_LUT_LEN       256         /* samples per waveform period          */
#define SG_DAC_VREF      3.3f        /* full-scale DAC output, V             */
#define SG_PULSE_GPIO    27
#define SG_PULSE_MAX_HZ  10000000

typedef enum {
    SG_SINE, SG_SQUARE, SG_TRIANGLE, SG_RAMP, SG_NOISE, SG_DC, SG_ARB, SG_WAVE_COUNT
} sg_wave_t;

typedef struct {
    bool      on;
    sg_wave_t wave;
    float     freq;        /* Hz                                            */
    float     amp;         /* V peak-to-peak                                */
    float     offset;      /* V (DC level of waveform centre)               */
    float     duty;        /* % - square duty / triangle symmetry           */
    float     phase;       /* degrees                                       */
    bool      sweep;       /* frequency sweep freq -> sweep_stop             */
    bool      sweep_log;
    float     sweep_stop;  /* Hz                                            */
    float     sweep_time;  /* s                                             */
} sg_chan_cfg_t;

typedef struct {
    bool  on;
    float freq;            /* Hz requested                                  */
    float duty;            /* %                                             */
    float actual;          /* Hz actually produced (read-only)              */
} sg_pulse_cfg_t;

void sg_init(void);
void sg_set_channel(int ch, const sg_chan_cfg_t *cfg);
void sg_get_channel(int ch, sg_chan_cfg_t *out);
void sg_set_arb(int ch, const uint8_t samples[SG_LUT_LEN]);
void sg_set_pulse(const sg_pulse_cfg_t *cfg);
void sg_get_pulse(sg_pulse_cfg_t *out);
void sg_sync_phase(void);
