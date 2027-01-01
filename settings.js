/*
 * Shared defaults for PDF Download Buttons.
 * Loaded as a classic script by the service worker (importScripts), the popup
 * (<script>) and the content scripts (manifest "js" list), so all three
 * contexts agree on the same keys and default values.
 */
const PDFDL_DEFAULTS = Object.freeze({
  enabled: true, // master switch: show buttons at all
  showLabels: false, // inline buttons show the word "Download" next to the icon
  showEmbeds: true, // overlay button on embedded PDF viewers (iframe/embed/object)
  saveAs: false, // ask where to save each file
});
