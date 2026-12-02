// Script clássico (não-módulo), carregado antes do app.
// Se o app não sair da tela de "carregando" (ex.: arquivo velho no cache do navegador
// ou erro inesperado), mostra o motivo e um botão para recarregar sem cache.
(function () {
  'use strict';
  var errors = [];
  window.addEventListener('error', function (e) {
    errors.push(e.message || (e.target && e.target.src ? 'Falha ao carregar ' + e.target.src : 'erro'));
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    errors.push((r && r.message) || String(r));
  });

  setTimeout(function () {
    var app = document.getElementById('app');
    if (!app || !app.querySelector('.splash')) return; // abriu normalmente
    app.textContent = '';
    var wrap = document.createElement('div');
    wrap.className = 'auth';
    var card = document.createElement('div');
    card.className = 'card';
    var h = document.createElement('h2');
    h.textContent = 'O app não terminou de carregar';
    var p = document.createElement('p');
    p.className = 'note';
    p.textContent = 'Provavelmente o navegador guardou uma versão antiga dos arquivos. Toque em "Recarregar" ' +
      '(no computador, também funciona Ctrl+Shift+R).';
    card.appendChild(h);
    card.appendChild(p);
    if (errors.length) {
      var d = document.createElement('p');
      d.className = 'small muted';
      d.textContent = 'Detalhe: ' + errors.slice(-3).join(' | ');
      card.appendChild(d);
    }
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-block';
    btn.textContent = 'Recarregar';
    btn.addEventListener('click', function () {
      // Novo endereço = o navegador busca a página de novo.
      location.replace(location.pathname + '?v=' + Date.now() + location.hash);
    });
    card.appendChild(btn);
    wrap.appendChild(card);
    app.appendChild(wrap);
  }, 15000);
})();
