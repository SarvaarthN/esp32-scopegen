#include "wifi.h"

#include <string.h>
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_log.h"
#include "mdns.h"
#include "sdkconfig.h"

static const char *TAG = "wifi";

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_AP_STACONNECTED) {
        ESP_LOGI(TAG, "client joined access point");
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        ESP_LOGI(TAG, "joined \"%s\": open http://" IPSTR "/  or  http://%s.local/",
                 CONFIG_SG_STA_SSID, IP2STR(&e->ip_info.ip), CONFIG_SG_HOSTNAME);
    }
}

void wifi_start(void)
{
    const bool sta = strlen(CONFIG_SG_STA_SSID) > 0;

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_ap();
    if (sta) esp_netif_create_default_wifi_sta();

    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));

    wifi_config_t ap = { .ap = { .channel = 6, .max_connection = 4,
                                 .authmode = WIFI_AUTH_WPA2_PSK } };
    strlcpy((char *)ap.ap.ssid, CONFIG_SG_AP_SSID, sizeof ap.ap.ssid);
    ap.ap.ssid_len = strlen(CONFIG_SG_AP_SSID);
    strlcpy((char *)ap.ap.password, CONFIG_SG_AP_PASS, sizeof ap.ap.password);
    if (strlen(CONFIG_SG_AP_PASS) < 8) ap.ap.authmode = WIFI_AUTH_OPEN;

    ESP_ERROR_CHECK(esp_wifi_set_mode(sta ? WIFI_MODE_APSTA : WIFI_MODE_AP));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap));
    if (sta) {
        wifi_config_t st = {0};
        strlcpy((char *)st.sta.ssid, CONFIG_SG_STA_SSID, sizeof st.sta.ssid);
        strlcpy((char *)st.sta.password, CONFIG_SG_STA_PASS, sizeof st.sta.password);
        ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &st));
    }
    ESP_ERROR_CHECK(esp_wifi_start());
    esp_wifi_set_ps(WIFI_PS_NONE);                   /* lowest latency */

    ESP_ERROR_CHECK(mdns_init());
    mdns_hostname_set(CONFIG_SG_HOSTNAME);
    mdns_instance_name_set("ESP32 ScopeGen");
    mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0);

    ESP_LOGI(TAG, "access point \"%s\": open http://192.168.4.1/  or  http://%s.local/",
             CONFIG_SG_AP_SSID, CONFIG_SG_HOSTNAME);
}
