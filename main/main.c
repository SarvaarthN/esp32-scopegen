/*
 * ESP32 ScopeGen - 3-channel oscilloscope + 2-channel function generator
 * with a browser GUI served over Wi-Fi.
 */
#include "nvs_flash.h"
#include "wifi.h"
#include "siggen.h"
#include "scope.h"
#include "web.h"

void app_main(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);

    wifi_start();
    sg_init();
    web_start();
    sc_init(web_send_frame, web_state_changed);
}
