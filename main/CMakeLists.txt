idf_component_register(
    SRCS "main.c" "wifi.c" "siggen.c" "scope.c" "web.c"
    INCLUDE_DIRS "."
    REQUIRES driver esp_adc esp_wifi esp_netif esp_event esp_http_server nvs_flash esp_timer
    EMBED_FILES "../web/index.html" "../web/style.css" "../web/app.js"
)
