// account/privacy.html
// The choice is read and stored by market-data-logger.js, the script that sends
// the data, so this page cannot show something else than what is in force.
document.addEventListener("DOMContentLoaded", function () {
  var intel = window.DefiIntel;
  var input = document.getElementById("pref-usage");
  var state = document.getElementById("pref-usage-state");
  var note  = document.getElementById("pref-usage-note");

  // Left by an earlier version of this page. Nothing ever read it.
  try { localStorage.removeItem("defi:research:consent"); } catch (_) { /* storage is blocked, so there is nothing to remove */ }

  if (!intel) {
    // A switch drawn as off would claim a state that was never read.
    input.parentNode.hidden = true;
    state.dataset.on = "false";
    state.textContent = "Unavailable";
    note.textContent = "This setting could not be loaded. Reload the page to try again.";
    return;
  }

  function paint() {
    var on = intel.getConsent() === "on";
    input.checked = on;
    state.dataset.on = String(on);
    state.textContent = on ? "On" : "Off";
    return on;
  }

  paint();
  input.disabled = false;
  input.addEventListener("change", function () {
    var wanted = input.checked;
    intel.setConsent(wanted ? "on" : "off");
    var on = paint();
    note.textContent = on !== wanted
      ? "Your browser did not save this. Sharing is still " + (on ? "on" : "off") + ". Allow this site to store data, then try again."
      : on ? "Saved. This browser now shares usage data." : "Saved. This browser does not share usage data.";
  });
  // Changed in another tab or by the dashboard's question, or the page came back
  // from the browser's cache. What was said here about the last change is then no
  // longer true.
  ["storage", "pageshow"].forEach(function (type) {
    window.addEventListener(type, function () {
      var was = input.checked;
      if (paint() !== was) note.textContent = "";
    });
  });
});
