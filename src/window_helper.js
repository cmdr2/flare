(function () {
  if (window.__flareWindowHelperInstalled) {
    return;
  }
  window.__flareWindowHelperInstalled = true;

  function invokeFlare(cmd, args) {
    var core = window.__TAURI__ && window.__TAURI__.core;
    if (!core || typeof core.invoke !== 'function') {
      console.error('[flare] Tauri IPC unavailable');
      return null;
    }
    return core.invoke(cmd, args);
  }

  function openFlareWindow(url) {
    var pending = invokeFlare('flare_open_window', { url: url });
    if (pending && typeof pending.catch === 'function') {
      pending.catch(function (err) {
        console.error('[flare] failed to open window', url, err);
      });
    }
  }

  function flareUrlOf(href) {
    if (typeof href !== 'string' || href.length === 0) {
      return null;
    }
    try {
      var parsed = new URL(href, window.location.href);
      if (parsed.protocol === 'flare:') {
        return parsed.href;
      }
    } catch (_err) {
      return null;
    }
    return null;
  }

  document.addEventListener(
    'click',
    function (event) {
      if (event.defaultPrevented || event.button !== 0) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      var target = event.target;
      var anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
      if (!anchor) {
        return;
      }
      var flareUrl = flareUrlOf(anchor.getAttribute('href'));
      if (!flareUrl) {
        return;
      }
      event.preventDefault();
      openFlareWindow(flareUrl);
    },
    true
  );

  var originalOpen = window.open;
  window.open = function (url, target, features) {
    var href = typeof url === 'string' ? url : url && url.href;
    var flareUrl = flareUrlOf(href);
    if (flareUrl) {
      openFlareWindow(flareUrl);
      return null;
    }
    return originalOpen ? originalOpen.call(window, url, target, features) : null;
  };
})();
