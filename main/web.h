#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

void web_start(void);
bool web_send_frame(const uint8_t *data, size_t len);   /* sc_frame_cb_t */
void web_state_changed(void);                           /* sc_state_cb_t */
