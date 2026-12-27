(function () {
  'use strict';

  var token = location.pathname.split('/').filter(Boolean).pop() || '';
  var STATUS_TEXT = {
    created: 'Choose a coin and network',
    awaiting_payment: 'Waiting for payment',
    confirming: 'Payment seen — confirming on the network',
    paid: 'Payment received',
    expired: 'Payment window expired',
    review: 'Payment under review — please contact support',
  };
  var PAYMENT_STATUS_TEXT = {
    awaiting_payment: 'Waiting for payment',
    confirming: 'Confirming on-chain…',
    paid: 'Paid',
    expired: 'Expired',
    review: 'Under review',
  };
  var state = {
    view: null,
    clockOffset: 0,
    busy: false,
    chooserOpen: false,
    chooserError: '',
    renderedQrAddress: '',
    warningsRendered: false,
    countdownTimer: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function show(id, visible) {
    $(id).classList.toggle('hidden', !visible);
  }

  function formatRemaining(ms) {
    if (ms <= 0) return '0:00';
    var totalSeconds = Math.floor(ms / 1000);
    var minutes = Math.floor(totalSeconds / 60);
    var seconds = totalSeconds % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
  }

  function updateCountdown() {
    var view = state.view;
    var el = $('countdown');
    if (!view || !view.choice) {
      el.textContent = '—';
      return;
    }
    if (view.status === 'paid') {
      el.textContent = 'Paid';
      return;
    }
    var remaining = view.expires_at - (Date.now() + state.clockOffset);
    el.textContent = remaining > 0 ? formatRemaining(remaining) : '0:00';
  }

  function renderQr(address) {
    var container = $('qr');
    if (state.renderedQrAddress === address) return;
    state.renderedQrAddress = address;
    container.textContent = '';
    if (!address) return;
    try {
      var qr = QRCodeLib(0, 'M');
      qr.addData(address);
      qr.make();
      container.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2 });
    } catch {
      container.textContent = 'QR code unavailable';
    }
  }

  function copyToClipboard(text, button) {
    if (!text) return;
    var original = button.textContent;
    var done = function () {
      button.textContent = 'Copied';
      setTimeout(function () {
        button.textContent = original;
      }, 1500);
    };
    var fallback = function () {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.className = 'hidden';
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        button.textContent = 'Copy failed';
      }
      document.body.removeChild(area);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  function showError(message) {
    $('error-text').textContent = message;
    show('loading', false);
    show('chooser', false);
    show('payment', false);
    show('done', false);
    show('error', true);
  }

  function selectPair(network, tokenSymbol) {
    if (state.busy) return;
    state.busy = true;
    state.chooserError = '';
    renderChooser();
    fetch('/api/checkout/' + encodeURIComponent(token) + '/choice', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ network: network, token: tokenSymbol }),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            if (!res.ok) {
              var message = data && data.error && data.error.message ? data.error.message : 'Could not select that option.';
              throw new Error(message);
            }
            return data;
          });
      })
      .then(function (data) {
        state.busy = false;
        state.chooserOpen = false;
        state.clockOffset = data.server_now - Date.now();
        render(data);
      })
      .catch(function (err) {
        state.busy = false;
        state.chooserError = err && err.message ? err.message : 'Could not select that option.';
        renderChooser();
        renderChooserError();
      });
  }

  function renderChooserError() {
    var el = $('chooser-error');
    el.textContent = state.chooserError;
    el.classList.toggle('hidden', state.chooserError === '');
  }

  function renderChooser() {
    var view = state.view;
    if (!view) return;
    var list = $('pair-list');
    list.textContent = '';
    view.pairs.forEach(function (pair) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'pair-btn';
      if (view.choice && view.choice.network === pair.network && view.choice.token === pair.token) {
        button.classList.add('selected');
      }
      button.disabled = state.busy;
      var name = document.createElement('span');
      name.className = 'pair-name';
      name.textContent = pair.token;
      var network = document.createElement('span');
      network.className = 'pair-network';
      network.textContent = pair.network_label;
      button.appendChild(name);
      button.appendChild(network);
      button.addEventListener('click', function () {
        selectPair(pair.network, pair.token);
      });
      list.appendChild(button);
    });
  }

  function render(view) {
    state.view = view;
    state.clockOffset = view.server_now - Date.now();
    show('loading', false);
    show('error', false);

    $('status-line').textContent = STATUS_TEXT[view.status] || view.status;

    var chooserVisible =
      view.pairs.length > 0 && (view.status === 'created' || (view.status === 'awaiting_payment' && state.chooserOpen));
    show('chooser', chooserVisible);
    if (chooserVisible) renderChooser();
    renderChooserError();

    if (view.choice) {
      show('payment', true);
      $('coin-label').textContent = view.choice.label;
      $('network-label').textContent = view.choice.network_label;
      $('price-label').textContent = view.price + ' USD';
      $('payment-status').textContent = PAYMENT_STATUS_TEXT[view.status] || view.status;
      $('amount').textContent = view.choice.amount;
      $('address').textContent = view.choice.address || 'Unavailable';
      $('copy-amount').disabled = false;
      $('copy-address').disabled = !view.choice.address;
      renderQr(view.choice.address || '');
      show('change-choice', view.status === 'awaiting_payment' && view.pairs.length > 0);
    } else {
      show('payment', false);
      renderQr('');
    }

    if (!state.warningsRendered) {
      var warnings = $('warnings');
      view.warnings.forEach(function (warning) {
        var item = document.createElement('li');
        item.textContent = warning;
        warnings.appendChild(item);
      });
      state.warningsRendered = true;
    }

    var doneText = '';
    if (view.status === 'paid') doneText = 'Payment confirmed. You can return to the website.';
    else if (view.status === 'expired') doneText = 'This payment window has expired. Do not send funds to this address for this order.';
    else if (view.status === 'review') doneText = 'This payment is being reviewed. Please contact support before sending anything else.';
    $('done-text').textContent = doneText;
    show('done', doneText !== '');

    if (view.status === 'paid' || view.status === 'expired') {
      show('chooser', false);
    }
    updateCountdown();
  }

  function refresh() {
    if (state.busy || document.hidden) return;
    state.busy = true;
    fetch('/api/checkout/' + encodeURIComponent(token), { headers: { accept: 'application/json' } })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            if (!res.ok) {
              var message = data && data.error && data.error.message ? data.error.message : 'Could not load this order.';
              throw new Error(message);
            }
            return data;
          });
      })
      .then(function (data) {
        state.busy = false;
        state.chooserError = '';
        render(data);
      })
      .catch(function (err) {
        state.busy = false;
        if (!state.view) {
          showError(err && err.message ? err.message : 'Could not load this order.');
        }
      });
  }

  function bind() {
    $('copy-amount').addEventListener('click', function () {
      if (state.view && state.view.choice) copyToClipboard(state.view.choice.amount, this);
    });
    $('copy-address').addEventListener('click', function () {
      if (state.view && state.view.choice && state.view.choice.address) {
        copyToClipboard(state.view.choice.address, this);
      }
    });
    $('change-choice').addEventListener('click', function () {
      state.chooserOpen = !state.chooserOpen;
      render(state.view);
      if (state.chooserOpen) $('chooser').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  bind();
  refresh();
  state.countdownTimer = setInterval(updateCountdown, 1000);
  setInterval(refresh, 3000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refresh();
  });
})();
