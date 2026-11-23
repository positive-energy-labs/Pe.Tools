/** Pea's floor as the dock must hold it, declared by the composer that needs it, and published
 * to the dock as chat's `router.dock.floor`. At comfort
 * density the composer's controls unwrapped measure 236px, between the chat column's two side
 * lanes of 40, beside the folded threads rail (32) and its gutter (8). A composer change moves
 * it here. The chat column still measures and reports its live floor, which raises this one.
 * Kept out of composer.tsx, which loads lazily, so the dock reads it without pulling the
 * composer into the root bundle. */
export const COMPOSER_PANE_FLOOR = 236 + 2 * 40 + 32 + 8;
