/* ============================================================================
   rackō — login real (Supabase Auth) + barra de navegação
   Arquivo compartilhado pelos três sistemas (CRM, Vendas e Financeiro).
   Precisa estar na MESMA pasta dos três .html no GitHub.
   - Login com e-mail + senha (contas criadas no painel do Supabase).
   - A sessão é guardada neste navegador; os três sistemas compartilham o mesmo login.
   - Todas as chamadas ao banco passam a usar o token do usuário logado.
   - Perfis: "master" (acesso total) e "colaboradora" (sem o financeiro).
   ============================================================================ */
(function () {
  'use strict';

  var SB_URL = 'https://mheaekdzqdovryioxicj.supabase.co';
  var SB_KEY = 'sb_publishable_wCEHKzmkwOnLoobGHkuYsA_-d5nTZLq';
  var LS_KEY = 'racko_auth_v1';
  var _fetch = window.fetch.bind(window);
  var session = null;

  // ───────────────────────── armazenamento da sessão ─────────────────────────
  function readStore(store) {
    try { var s = store.getItem(LS_KEY); return s ? JSON.parse(s) : null; } catch (e) { return null; }
  }
  function loadSession() { return readStore(window.localStorage) || readStore(window.sessionStorage); }
  function saveSession(s, persist) {
    try {
      var main = persist === false ? window.sessionStorage : window.localStorage;
      var other = persist === false ? window.localStorage : window.sessionStorage;
      main.setItem(LS_KEY, JSON.stringify(s));
      other.removeItem(LS_KEY);
    } catch (e) { /* armazenamento bloqueado: segue só em memória */ }
    session = s;
  }
  function clearSession() {
    try { window.localStorage.removeItem(LS_KEY); window.sessionStorage.removeItem(LS_KEY); } catch (e) {}
    session = null;
  }
  function isPersistent() { return !!readStore(window.localStorage); }

  function now() { return Math.floor(Date.now() / 1000); }
  function fresh(s, margem) { return !!(s && s.access_token && s.expires_at - now() > (margem == null ? 45 : margem)); }

  function fromAuthResponse(j) {
    var u = j.user || {};
    var role = (u.app_metadata && u.app_metadata.role) || 'colaboradora'; // sem perfil definido = menor acesso
    return {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: j.expires_at || (now() + (j.expires_in || 3600)),
      email: u.email || '',
      role: role
    };
  }

  // ───────────────────────── chamadas ao Auth ─────────────────────────
  function authCall(path, body, token, method) {
    var headers = { 'Content-Type': 'application/json', 'apikey': SB_KEY };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return _fetch(SB_URL + '/auth/v1/' + path, { method: method || 'POST', headers: headers, body: body ? JSON.stringify(body) : undefined });
  }

  function traduzErro(status, j) {
    var msg = (j && (j.error_description || j.msg || j.message || j.error)) || '';
    if (/invalid login|invalid_credentials|invalid grant/i.test(msg + ' ' + ((j && j.error_code) || ''))) return 'e-mail ou senha incorretos';
    if (/email not confirmed/i.test(msg)) return 'e-mail ainda não confirmado — peça para liberar o acesso no Supabase';
    if (status === 429 || /rate limit|too many/i.test(msg)) return 'muitas tentativas — aguarde alguns minutos';
    if (status === 422 && /password/i.test(msg)) return 'a senha não atende aos requisitos (mínimo 6 caracteres)';
    return msg || ('erro ' + status);
  }

  function login(email, senha, persist) {
    return authCall('token?grant_type=password', { email: email, password: senha }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || !j.access_token) return { ok: false, erro: traduzErro(r.status, j) };
        saveSession(fromAuthResponse(j), persist);
        return { ok: true };
      });
    }, function () { return { ok: false, erro: 'sem conexão com a internet' }; });
  }

  // Renova o token. Seguro com várias janelas abertas (usa trava entre abas e relê a sessão salva).
  var refreshing = null;
  function refresh(force) {
    if (refreshing) return refreshing;
    var run = function () {
      var stored = loadSession();                       // outra janela pode já ter renovado
      if (stored) session = stored;
      if (!force && fresh(session)) return Promise.resolve(true);
      // após um 401: se a sessão salva já é outra (renovada por outra janela), basta usá-la
      if (force && refresh._falhouCom && stored && stored.access_token !== refresh._falhouCom && fresh(stored, 60)) return Promise.resolve(true);
      if (!session || !session.refresh_token) return Promise.resolve(false);
      var persist = isPersistent();
      return authCall('token?grant_type=refresh_token', { refresh_token: session.refresh_token }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (r.ok && j.access_token) {
            var s = fromAuthResponse(j);
            if (!s.email && session) s.email = session.email;
            saveSession(s, persist);
            return true;
          }
          if (r.status === 400 || r.status === 401 || r.status === 403) {
            // outra janela pode ter renovado nesse meio-tempo
            var again = loadSession();
            if (again && again.refresh_token !== session.refresh_token && fresh(again)) { session = again; return true; }
            clearSession();
          }
          return false;
        });
      }, function () { return false; });                  // sem internet: mantém a sessão
    };
    var p = (navigator.locks && navigator.locks.request)
      ? navigator.locks.request('racko_auth_refresh', run)
      : run();
    refreshing = Promise.resolve(p).then(function (v) { refreshing = null; return v; }, function () { refreshing = null; return false; });
    return refreshing;
  }

  // ───────────────────────── intercepta as chamadas ao banco ─────────────────────────
  function normHeaders(h) {
    var out = {};
    if (!h) return out;
    if (typeof Headers !== 'undefined' && h instanceof Headers) { h.forEach(function (v, k) { out[k] = v; }); return out; }
    if (Array.isArray(h)) { h.forEach(function (p) { out[p[0]] = p[1]; }); return out; }
    for (var k in h) out[k] = h[k];
    return out;
  }
  function isRest(url) { return typeof url === 'string' && url.indexOf(SB_URL + '/rest/v1') === 0; }

  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!isRest(url)) return _fetch(input, init);
    init = init || {};
    var go = function () {
      var h = normHeaders(init.headers);
      for (var k in h) if (k.toLowerCase() === 'authorization') delete h[k];
      if (session && session.access_token) h['Authorization'] = 'Bearer ' + session.access_token;
      else h['Authorization'] = 'Bearer ' + SB_KEY;
      h['apikey'] = SB_KEY;
      var i2 = {}; for (var x in init) i2[x] = init[x]; i2.headers = h;
      return _fetch(input, i2);
    };
    var pre = (session && !fresh(session)) ? refresh() : Promise.resolve(true);
    return pre.then(function () {
      var usado = session && session.access_token;
      return go().then(function (r) {
        if (r.status === 401 && session) {
          refresh._falhouCom = usado;
          return refresh(true).then(function (ok) {
            if (ok) return go();
            if (!session) mostrarLogin('Sua sessão expirou. Entre novamente.');
            return r;
          });
        }
        return r;
      });
    });
  };

  // ───────────────────────── interface: tela de login ─────────────────────────
  var CSS = [
    'html.racko-auth-on #loginScreen{display:none!important}',
    '#racko-login{position:fixed;inset:0;z-index:2147483000;background:#0f0d0a;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:20px;font-family:"Rajdhani",system-ui,sans-serif}',
    '#racko-login .rl-logo{font-family:"Cormorant Garamond",Georgia,serif;font-size:42px;font-style:italic;font-weight:300;color:#d4a83a;letter-spacing:6px;margin-bottom:4px}',
    '#racko-login .rl-sub{font-size:10px;letter-spacing:4px;text-transform:uppercase;color:#a89880;margin-bottom:34px}',
    '#racko-login .rl-box{background:#161208;border:1px solid rgba(212,168,58,.25);padding:30px;width:100%;max-width:360px;box-sizing:border-box}',
    '#racko-login .rl-title{font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#a89880;margin-bottom:18px;text-align:center}',
    '#racko-login label{display:block;font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#a89880;margin-bottom:6px}',
    '#racko-login input[type=email],#racko-login input[type=password]{width:100%;box-sizing:border-box;background:#1e1a14;border:1px solid rgba(212,168,58,.4);color:#f0e4cc;font-family:inherit;font-size:16px;padding:11px 14px;outline:none;margin-bottom:14px}',
    '#racko-login input:focus{border-color:#d4a83a}',
    '#racko-login .rl-manter{display:flex;align-items:center;gap:8px;font-size:12px;color:#a89880;margin:2px 0 14px;letter-spacing:1px;text-transform:none}',
    '#racko-login .rl-manter input{width:auto;margin:0}',
    '#racko-login button.rl-btn{width:100%;background:#d4a83a;border:none;color:#0f0d0a;font-family:"Cormorant Garamond",Georgia,serif;font-size:17px;font-style:italic;font-weight:600;letter-spacing:2px;padding:13px;cursor:pointer}',
    '#racko-login button.rl-btn:disabled{opacity:.6;cursor:wait}',
    '#racko-login .rl-erro{font-size:13px;color:#e8a090;text-align:center;margin-top:12px;min-height:18px;letter-spacing:.5px}',
    '#racko-login .rl-ajuda{font-size:11px;color:#6b6560;text-align:center;margin-top:16px;letter-spacing:1px}',
    '#racko-nav{display:flex;align-items:center;gap:4px;background:#0b0906;border-bottom:1px solid rgba(212,168,58,.3);padding:0 14px;min-height:36px;font-family:"Rajdhani",system-ui,sans-serif;font-size:12px;letter-spacing:2px;text-transform:uppercase;box-sizing:border-box;position:relative;z-index:50}',
    '#racko-nav .rn-logo{font-family:"Cormorant Garamond",Georgia,serif;font-style:italic;font-size:16px;letter-spacing:3px;color:#d4a83a;margin-right:14px;text-transform:none}',
    '#racko-nav a{color:#a89880;text-decoration:none;padding:10px 10px;border-bottom:2px solid transparent;line-height:14px}',
    '#racko-nav a:hover{color:#f0e4cc}',
    '#racko-nav a.on{color:#d4a83a;border-bottom-color:#d4a83a}',
    '#racko-nav .rn-sp{flex:1}',
    '#racko-nav .rn-me{color:#6b6560;font-size:11px;letter-spacing:1px;text-transform:none;margin-right:10px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '#racko-nav button{background:transparent;border:1px solid rgba(255,255,255,.12);color:#a89880;font-family:inherit;font-size:11px;letter-spacing:2px;text-transform:uppercase;padding:5px 12px;cursor:pointer}',
    '#racko-nav button:hover{color:#e8a090;border-color:rgba(232,160,144,.5)}',
    '@media(max-width:560px){#racko-nav .rn-me{display:none}#racko-nav .rn-logo{display:none}#racko-nav a{padding:10px 8px}}',
    '@media print{#racko-nav,#racko-login{display:none!important}}'
  ].join('\n');

  function injetaCss() {
    if (document.getElementById('racko-auth-css')) return;
    var st = document.createElement('style'); st.id = 'racko-auth-css'; st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function mostrarLogin(aviso) {
    pronto(function () {
      injetaCss();
      if (document.getElementById('racko-login')) {
        var e0 = document.getElementById('rl-erro'); if (e0 && aviso) e0.textContent = aviso;
        return;
      }
      var el = document.createElement('div'); el.id = 'racko-login';
      el.innerHTML =
        '<div class="rl-logo">rackō</div><div class="rl-sub">studio de joias</div>' +
        '<form class="rl-box" id="rl-form" autocomplete="on">' +
        '<div class="rl-title">acesso ao sistema</div>' +
        '<label for="rl-email">e-mail</label><input type="email" id="rl-email" name="username" autocomplete="username" inputmode="email" required>' +
        '<label for="rl-senha">senha</label><input type="password" id="rl-senha" name="password" autocomplete="current-password" required>' +
        '<label class="rl-manter"><input type="checkbox" id="rl-manter" checked> manter conectado neste aparelho</label>' +
        '<button class="rl-btn" id="rl-btn" type="submit">entrar →</button>' +
        '<div class="rl-erro" id="rl-erro"></div>' +
        '<div class="rl-ajuda">esqueceu a senha? peça a redefinição para a administradora do sistema</div>' +
        '</form>';
      document.body.appendChild(el);
      var erro = document.getElementById('rl-erro'); if (aviso) erro.textContent = aviso;
      var email = document.getElementById('rl-email');
      try { email.value = window.localStorage.getItem('racko_ultimo_email') || ''; } catch (e) {}
      (email.value ? document.getElementById('rl-senha') : email).focus();
      document.getElementById('rl-form').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var btn = document.getElementById('rl-btn');
        var em = email.value.trim(), pw = document.getElementById('rl-senha').value;
        if (!em || !pw) { erro.textContent = 'informe e-mail e senha'; return; }
        btn.disabled = true; erro.textContent = 'verificando…';
        login(em, pw, document.getElementById('rl-manter').checked).then(function (r) {
          if (r.ok) {
            try { window.localStorage.setItem('racko_ultimo_email', em); } catch (e) {}
            window.location.reload();
          } else {
            btn.disabled = false; erro.textContent = r.erro; document.getElementById('rl-senha').value = '';
          }
        });
      });
    });
  }

  function bloquearPagina(msg) {
    pronto(function () {
      injetaCss();
      var el = document.getElementById('racko-login');
      if (el) el.remove();
      el = document.createElement('div'); el.id = 'racko-login';
      el.innerHTML = '<div class="rl-logo">rackō</div><div class="rl-sub">acesso restrito</div>' +
        '<div class="rl-box"><div class="rl-title">' + msg + '</div>' +
        '<a class="rl-btn" href="index.html" style="display:block;text-align:center;text-decoration:none;background:#d4a83a;color:#0f0d0a;padding:13px;font-family:Georgia,serif;font-style:italic;font-weight:600;letter-spacing:2px">voltar ao CRM</a>' +
        '<div class="rl-erro" style="margin-top:14px"><a href="#" id="rl-sair" style="color:#a89880">sair desta conta</a></div></div>';
      document.body.appendChild(el);
      document.getElementById('rl-sair').addEventListener('click', function (e) { e.preventDefault(); logout(); });
    });
  }

  // ───────────────────────── barra de navegação ─────────────────────────
  function montaNav() {
    if (!session || document.getElementById('racko-nav')) return;
    injetaCss();
    var p = (location.pathname || '').toLowerCase();
    var atual = /vendas\.html$/.test(p) ? 'vendas' : (/financeiro\.html$/.test(p) ? 'financeiro' : 'crm');
    var nav = document.createElement('div'); nav.id = 'racko-nav';
    var h = '<span class="rn-logo">rackō</span>' +
      '<a href="index.html" class="' + (atual === 'crm' ? 'on' : '') + '">CRM</a>' +
      '<a href="vendas.html" class="' + (atual === 'vendas' ? 'on' : '') + '">Vendas</a>';
    if (session.role === 'master') h += '<a href="financeiro.html" class="' + (atual === 'financeiro' ? 'on' : '') + '">Financeiro</a>';
    h += '<span class="rn-sp"></span><span class="rn-me" id="rn-me"></span><button type="button" id="rn-sair">sair</button>';
    nav.innerHTML = h;
    document.body.insertBefore(nav, document.body.firstChild);
    document.getElementById('rn-me').textContent = session.email || '';
    document.getElementById('rn-sair').addEventListener('click', logout);
  }

  // ───────────────────────── sair / trocar senha ─────────────────────────
  function logout() {
    var t = session && session.access_token;
    var fim = function () { clearSession(); window.location.reload(); };
    if (t) { authCall('logout', null, t).then(fim, fim); setTimeout(fim, 1500); } else fim();
  }

  function changePassword(nova) {
    if (!session) return Promise.resolve({ ok: false, erro: 'sessão expirada' });
    return refresh().then(function () {
      return authCall('user', { password: nova }, session && session.access_token, 'PUT').then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          return r.ok ? { ok: true } : { ok: false, erro: traduzErro(r.status, j) };
        });
      }, function () { return { ok: false, erro: 'sem conexão com a internet' }; });
    });
  }

  // ───────────────────────── util ─────────────────────────
  function pronto(fn) {
    if (document.body) fn(); else document.addEventListener('DOMContentLoaded', fn);
  }

  // ───────────────────────── início ─────────────────────────
  session = loadSession();
  document.documentElement.classList.add('racko-auth-on');
  injetaCss();

  if (!session || !session.refresh_token) {
    clearSession();
    mostrarLogin('');
  } else {
    pronto(montaNav);
    if (!fresh(session)) {
      refresh().then(function (ok) {
        if (!ok && !session) mostrarLogin('Sua sessão expirou. Entre novamente.');
      });
    }
    // mantém o token renovado enquanto a tela está aberta (inclusive ao voltar de repouso)
    setInterval(function () { if (session && !fresh(session, 300)) refresh(); }, 120000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && session && !fresh(session, 120)) refresh().then(function (ok) {
        if (!ok && !session) mostrarLogin('Sua sessão expirou. Entre novamente.');
      });
    });
  }

  // outra janela entrou/saiu → acompanha
  window.addEventListener('storage', function (e) {
    if (e.key !== LS_KEY) return;
    var novo = loadSession();
    if (!novo && session) window.location.reload();      // saiu em outra janela
    else if (novo) session = novo;                        // token renovado em outra janela
  });

  window.rackoAuth = {
    loggedIn: function () { return !!(session && session.refresh_token); },
    role: function () { return session ? session.role : null; },
    isMaster: function () { return !!session && session.role === 'master'; },
    email: function () { return session ? session.email : ''; },
    logout: logout,
    changePassword: changePassword,
    blockPage: bloquearPagina
  };
})();
