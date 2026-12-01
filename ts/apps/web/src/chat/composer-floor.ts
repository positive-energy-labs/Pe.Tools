/** The dock prefers this width before it folds Pea. A visible composer wraps below it. */
export const COMPOSER_PANE_FLOOR = 236 + 2 * 40 + 32 + 8;

/** The chat's comfortable width: its reading measure (76 characters of prose) and both side lanes.
 * ponytail: the default density's tokens (`chat-shell.css` `--chat-measure`, kit `--side-lane`); a
 * width the dock grows toward, never a floor the fit holds. */
export const CHAT_READING_WIDTH = Math.round(13 * 0.6 * 76 + 2 * 8 + 2 * 40);
