/*
 * 3-channel oscilloscope on ADC1 continuous (DMA) mode
 *   CH1 GPIO36 (ADC1_CH0)   CH2 GPIO39 (ADC1_CH3)   CH3 GPIO34 (ADC1_CH6)
 */
#pragma once
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

#define SC_NCH          3
#define SC_POINTS       1000        /* samples per channel across 10 divisions */
#define SC_ADC_MAX_RATE 600000      /* aggregate ADC conversions/s (all channels) */
#define SC_ADC_MIN_RATE 20000       /* hardware minimum, slower = decimation   */
#define SC_ROLL_TDIV    0.1f        /* s/div at/above which AUTO becomes roll  */

typedef enum { SC_TRIG_AUTO, SC_TRIG_NORMAL, SC_TRIG_SINGLE } sc_trig_mode_t;
typedef enum { SC_EDGE_RISING, SC_EDGE_FALLING } sc_edge_t;

typedef struct {
    uint8_t        en_mask;     /* bit n = channel n displayed            */
    float          tdiv;        /* s/div                                  */
    uint8_t        trig_src;    /* 0..2                                   */
    sc_edge_t      trig_edge;
    sc_trig_mode_t trig_mode;
    float          trig_level;  /* V                                      */
    float          trig_pos;    /* 0..1: fraction of the frame pre-trigger*/
    bool           run;
} sc_cfg_t;

/* Binary frame sent to clients (little endian), followed by
   n x uint16 millivolts for every channel set in mask, in channel order. */
typedef struct __attribute__((packed)) {
    uint8_t  magic;     /* 'F' triggered/auto frame, 'R' roll chunk          */
    uint8_t  mask;
    uint8_t  flags;     /* bit0 triggered, bit1 acquisition stopped (single) */
    uint8_t  reserved;
    uint16_t n;
    int16_t  trig;      /* index of first sample past the trigger, -1 none   */
    float    dt;        /* seconds per sample                                */
    uint32_t seq;
} sc_frame_hdr_t;

/* Return true if the frame was taken; then call sc_frame_done() once sent. */
typedef bool (*sc_frame_cb_t)(const uint8_t *data, size_t len);
typedef void (*sc_state_cb_t)(void);

void  sc_init(sc_frame_cb_t on_frame, sc_state_cb_t on_state);
void  sc_set_config(const sc_cfg_t *cfg);
void  sc_get_config(sc_cfg_t *out);
void  sc_frame_done(void);
float sc_sample_rate(void);         /* effective per-channel rate, Hz */
