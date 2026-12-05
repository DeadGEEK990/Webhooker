/*
 * Webhooker frontend configuration.
 *
 * apiBase is optional. Leave it empty to auto-detect:
 *   - the same host on port 8000 when the page is served over HTTP(S);
 *   - http://127.0.0.1:8000 when the page is opened from the filesystem.
 *
 * The address can also be changed on the login page and is stored in
 * localStorage under "webhooker.apiBase".
 */
window.WEBHOOKER_CONFIG = {
  apiBase: ""
};
