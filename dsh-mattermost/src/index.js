/**
 * `@local/dsh-mattermost` — default entry is the Mattermost Satori adapter plugin (`MattermostBot`).
 *
 * The connector imports this class as its `adapter`; a Cordis composition may also mount it directly with
 * a Mattermost adapter configuration (`appId`, `serverUrl`, `token`). Supporting modules are exported from
 * their own subpaths (`./connector`, `./router`, `./kb-tools`).
 */

export { MattermostBot, MattermostBot as default } from './adapter/bot.js'
export { Config as MattermostConfig } from './adapter/config.js'
export { MattermostApi } from './adapter/api.js'
export { classify, MattermostApiError } from './adapter/errors.js'
