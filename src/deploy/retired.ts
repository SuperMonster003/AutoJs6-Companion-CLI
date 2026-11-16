/**
 * Retired package names of official plugins and the packages that replace them (Q18 A: such a plugin is planned like
 * any other, with the replacement named). The same snapshot as the app's CompanionRetiredPackages (`replacements` of
 * retired-packages.json in AutoJs6-Official-Plugins-Index, schema 1, 10 names on 2026-11-15); when deploy reads the
 * index anyway, the index's list is used instead.
 */
const PREFIX = 'io.github.supermonster003.autojs6.plugin.';

export const RETIRED_PACKAGES: ReadonlyMap<string, string> = new Map(
    [
        ['ai.agent', 'three.stove.agent'],
        ['screencolorpicker', 'three.color.picker'],
        ['accessibilitycompat', 'three.adapt.a11y'],
        ['angus.mail', 'three.stamp.mail'],
        ['videoplayer', 'three.amber.player'],
        ['readium.epub.reader', 'three.folio.epub'],
        ['imageviewer', 'three.maple.image'],
        ['imagetools', 'three.maple.image'],
        ['archivemanager', 'three.stack.archive'],
        ['opencc', 'three.hanzi.cc'],
    ].map(([from, to]) => [PREFIX + from, PREFIX + to] as [string, string]),
);
