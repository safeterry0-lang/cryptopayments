(function () {
  'use strict';

  var state = { overview: null, busy: false };

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatTime(ms) {
    if (!ms) return '—';
    try {
      return new Date(ms).toLocaleString();
    } catch {
      return String(ms);
    }
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function showError(message) {
    var node = $('admin-error');
    node.textContent = message || '';
    node.classList.toggle('hidden', !message);
  }

  function api(path, body) {
    return fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res
        .json()
        .catch(function () {
          return null;
        })
        .then(function (data) {
          if (!res.ok) {
            var message = data && data.error && data.error.message ? data.error.message : 'Request failed (' + res.status + ')';
            throw new Error(message);
          }
          return data;
        });
    });
  }

  function renderHealth(overview) {
    var container = $('health');
    clear(container);
    var grid = el('div', 'health-grid');

    var cursors = overview.watcher.cursors || [];
    var networks = ['tron', 'bsc', 'ethereum'];
    networks.forEach(function (network) {
      var row = cursors.filter(function (c) {
        return c.network === network;
      })[0];
      var item = el('div', 'health-item');
      item.appendChild(el('strong', null, network));
      item.appendChild(el('div', null, 'Last success: ' + (row ? formatTime(row.last_success_at) : 'never')));
      item.appendChild(el('div', 'muted', 'Cursor: ' + (row && row.cursor ? row.cursor : '—')));
      if (row && row.last_error) item.appendChild(el('div', 'error', row.last_error));
      grid.appendChild(item);
    });

    var lease = overview.watcher.lease;
    var leaseItem = el('div', 'health-item');
    leaseItem.appendChild(el('strong', null, 'Watcher lease'));
    if (lease && lease.holder) {
      leaseItem.appendChild(el('div', null, 'Held until ' + formatTime(lease.expires_at)));
    } else {
      leaseItem.appendChild(el('div', 'muted', 'Free'));
    }
    leaseItem.appendChild(el('div', 'muted', 'Webhooks pending: ' + overview.webhooks.pending + ', failed: ' + overview.webhooks.failed));
    grid.appendChild(leaseItem);

    container.appendChild(grid);
  }

  function renderReview(overview) {
    var container = $('review');
    clear(container);
    var rows = overview.review_transfers || [];
    if (rows.length === 0) {
      container.appendChild(el('p', 'muted', 'No items in review.'));
      return;
    }
    var table = el('table');
    var head = el('thead');
    var headRow = el('tr');
    ['ID', 'Network', 'Token', 'Amount', 'Tx hash', 'Reason', 'Order', 'Action'].forEach(function (label) {
      headRow.appendChild(el('th', null, label));
    });
    head.appendChild(headRow);
    table.appendChild(head);
    var body = el('tbody');
    rows.forEach(function (row) {
      var tr = el('tr');
      tr.appendChild(el('td', null, row.id));
      tr.appendChild(el('td', null, row.network));
      tr.appendChild(el('td', null, row.token || '—'));
      tr.appendChild(el('td', 'mono', row.raw_value + ' (units ' + row.amount_units + ')'));
      tr.appendChild(el('td', 'mono', row.tx_hash));
      tr.appendChild(el('td', null, row.review_reason || '—'));
      tr.appendChild(el('td', null, row.order_id === null ? 'unmatched' : row.order_id));
      var actionCell = el('td');
      var actions = el('div', 'actions');
      var resolveBtn = el('button', null, 'Resolve');
      resolveBtn.addEventListener('click', function () {
        var note = window.prompt('Resolution note (optional):', '');
        if (note === null) return;
        resolveAction('/api/admin/transfers/' + row.id + '/resolve', { note: note }, resolveBtn);
      });
      actions.appendChild(resolveBtn);
      actionCell.appendChild(actions);
      tr.appendChild(actionCell);
      body.appendChild(tr);
    });
    table.appendChild(body);
    container.appendChild(table);
  }

  function renderOrders(overview) {
    var container = $('orders');
    clear(container);
    var rows = overview.orders || [];
    if (rows.length === 0) {
      container.appendChild(el('p', 'muted', 'No orders yet.'));
      return;
    }
    var table = el('table');
    var head = el('thead');
    var headRow = el('tr');
    ['ID', 'Website order', 'Status', 'Price', 'Choice', 'Amount', 'Created', 'Expires', 'Actions'].forEach(function (label) {
      headRow.appendChild(el('th', null, label));
    });
    head.appendChild(headRow);
    table.appendChild(head);
    var body = el('tbody');
    rows.forEach(function (order) {
      var tr = el('tr');
      tr.appendChild(el('td', null, order.id));
      tr.appendChild(el('td', 'mono', order.website_order_id));
      var statusCell = el('td');
      statusCell.appendChild(el('span', 'pill status-' + order.status, order.status));
      tr.appendChild(statusCell);
      tr.appendChild(el('td', 'mono', order.price_units));
      tr.appendChild(el('td', null, order.network && order.token ? order.network + ' / ' + order.token : '—'));
      tr.appendChild(el('td', 'mono', order.amount_units === null ? '—' : order.amount_units));
      tr.appendChild(el('td', null, formatTime(order.created_at)));
      tr.appendChild(el('td', null, formatTime(order.expires_at)));
      var actionCell = el('td');
      var actions = el('div', 'actions');

      var noteBtn = el('button', null, 'Note');
      noteBtn.addEventListener('click', function () {
        var note = window.prompt('Note for order ' + order.id + ':', '');
        if (!note) return;
        resolveAction('/api/admin/orders/' + order.id + '/notes', { note: note }, noteBtn);
      });
      actions.appendChild(noteBtn);

      if (order.status === 'review') {
        var paidBtn = el('button', 'primary', 'Mark paid');
        paidBtn.addEventListener('click', function () {
          var note = window.prompt('Note for marking this order paid (e.g. refund handled):', '');
          if (note === null) return;
          resolveAction('/api/admin/orders/' + order.id + '/resolve', { outcome: 'paid', note: note }, paidBtn);
        });
        actions.appendChild(paidBtn);
        var expireBtn = el('button', null, 'Expire');
        expireBtn.addEventListener('click', function () {
          var note = window.prompt('Note for expiring this order:', '');
          if (note === null) return;
          resolveAction('/api/admin/orders/' + order.id + '/resolve', { outcome: 'expired', note: note }, expireBtn);
        });
        actions.appendChild(expireBtn);
      }
      actionCell.appendChild(actions);
      tr.appendChild(actionCell);
      body.appendChild(tr);
    });
    table.appendChild(body);
    container.appendChild(table);
  }

  function renderWebhooks(overview) {
    var container = $('webhooks');
    clear(container);
    var rows = overview.webhooks.recent || [];
    if (rows.length === 0) {
      container.appendChild(el('p', 'muted', 'No webhook events yet.'));
      return;
    }
    var table = el('table');
    var head = el('thead');
    var headRow = el('tr');
    ['ID', 'Event', 'Status', 'Attempts', 'Next attempt', 'Last error'].forEach(function (label) {
      headRow.appendChild(el('th', null, label));
    });
    head.appendChild(headRow);
    table.appendChild(head);
    var body = el('tbody');
    rows.forEach(function (row) {
      var tr = el('tr');
      tr.appendChild(el('td', null, row.id));
      tr.appendChild(el('td', 'mono', row.event_id));
      tr.appendChild(el('td', null, row.status));
      tr.appendChild(el('td', null, row.attempts));
      tr.appendChild(el('td', null, row.status === 'pending' ? formatTime(row.next_attempt_at) : '—'));
      tr.appendChild(el('td', 'mono', row.last_error || '—'));
      body.appendChild(tr);
    });
    table.appendChild(body);
    container.appendChild(table);
  }

  function renderAudit(overview) {
    var container = $('audit');
    clear(container);
    var rows = overview.audit || [];
    if (rows.length === 0) {
      container.appendChild(el('p', 'muted', 'No admin actions logged yet.'));
      return;
    }
    rows.forEach(function (row) {
      var item = el('div', 'audit-item');
      item.appendChild(el('div', null, formatTime(row.at) + ' — ' + row.actor + ' — ' + row.action + ' — ' + row.entity_type + ' ' + row.entity_id));
      if (row.details) item.appendChild(el('div', 'muted mono', row.details));
      container.appendChild(item);
    });
  }

  function render(overview) {
    state.overview = overview;
    $('refresh-time').textContent = 'Updated ' + formatTime(overview.server_now);
    renderHealth(overview);
    renderReview(overview);
    renderOrders(overview);
    renderWebhooks(overview);
    renderAudit(overview);
  }

  function load() {
    if (state.busy) return;
    state.busy = true;
    fetch('/api/admin/overview', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            if (!res.ok) {
              var message = data && data.error && data.error.message ? data.error.message : 'Could not load admin data (' + res.status + ')';
              throw new Error(message);
            }
            return data;
          });
      })
      .then(function (data) {
        state.busy = false;
        showError('');
        render(data);
      })
      .catch(function (err) {
        state.busy = false;
        showError(err && err.message ? err.message : 'Could not load admin data.');
      });
  }

  function resolveAction(path, body, button) {
    button.disabled = true;
    api(path, body)
      .then(function () {
        button.disabled = false;
        load();
      })
      .catch(function (err) {
        button.disabled = false;
        showError(err && err.message ? err.message : 'Action failed.');
      });
  }

  $('refresh-btn').addEventListener('click', load);
  load();
})();
