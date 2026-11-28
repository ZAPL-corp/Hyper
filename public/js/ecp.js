(function () {
    'use strict';

    var panel = document.getElementById('ecpPanel');
    if (!panel) return;

    var mode = panel.getAttribute('data-mode') === 'register' ? 'register' : 'login';
    var statusEl = document.getElementById('ecpStatus');
    var certSelect = document.getElementById('ecpCert');
    var actionBtn = document.getElementById('ecpAction');
    var refreshBtn = document.getElementById('ecpRefresh');
    var hintEl = document.getElementById('ecpHint');
    var certs = [];
    var pluginReady = false;

    function setStatus(text, kind) {
        if (!statusEl) return;
        statusEl.textContent = text || '';
        statusEl.className = 'ecp-status' + (kind ? ' ' + kind : '');
    }

    function b64(bytes) {
        var s = '';
        for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        return btoa(s);
    }

    function thumbNorm(t) {
        return String(t || '').toUpperCase().replace(/[^0-9A-F]/g, '');
    }

    function shortName(subject) {
        var m = String(subject || '').match(/CN=([^,]+)/i);
        return m ? m[1] : String(subject || '').slice(0, 60);
    }

    function showPasswordTab() {
        var pw = document.getElementById('passwordLoginBlock');
        var reg = document.getElementById('registerForm');
        if (pw) pw.style.display = '';
        if (reg) reg.style.display = '';
        panel.style.display = 'none';
        document.querySelectorAll('.login-tab').forEach(function (t) {
            t.classList.toggle('active', t.getAttribute('data-tab') === 'password');
        });
    }

    function showEcpTab() {
        var pw = document.getElementById('passwordLoginBlock');
        var reg = document.getElementById('registerForm');
        if (pw) pw.style.display = 'none';
        if (reg) reg.style.display = 'none';
        panel.style.display = 'block';
        document.querySelectorAll('.login-tab').forEach(function (t) {
            t.classList.toggle('active', t.getAttribute('data-tab') === 'ecp');
        });
        if (!pluginReady && typeof window.cadesplugin === 'undefined') pluginMissing();
    }

    function pluginMissing() {
        setStatus('Плагин КриптоПро ЭЦП не найден. Установите «CryptoPro Extension for CAdES Browser Plug-in» и КриптоПро CSP, затем перезагрузите страницу.', 'err');
        if (hintEl) hintEl.style.display = 'block';
        if (actionBtn) actionBtn.disabled = true;
    }

    function loadCertificates() {
        return cadesplugin.CreateObjectAsync('CAdESCOM.Store').then(function (store) {
            return store.Open(cadesplugin.CAPICOM_CURRENT_USER_STORE, 'My', cadesplugin.CAPICOM_STORE_OPEN_MAXIMUM_ALLOWED).then(function () {
                return store.Certificates;
            }).then(function (list) {
                var count = list.Count;
                var out = [];
                var chain = Promise.resolve();
                for (var i = 1; i <= count; i++) {
                    (function (idx) {
                        chain = chain.then(function () {
                            return list.Item(idx).then(function (cert) {
                                return Promise.all([cert.SubjectName, cert.Thumbprint]).then(function (vals) {
                                    out.push({ cert: cert, subject: String(vals[0] || ''), thumb: thumbNorm(vals[1]) });
                                });
                            });
                        });
                    })(i);
                }
                return chain.then(function () { return out; });
            });
        });
    }

    function fillCerts() {
        certSelect.innerHTML = '';
        if (!certs.length) {
            setStatus('В хранилище «Личные» не найдено ни одного сертификата с закрытым ключом.', 'err');
            actionBtn.disabled = true;
            return;
        }
        certs.forEach(function (c, i) {
            var opt = document.createElement('option');
            opt.value = String(i);
            opt.textContent = shortName(c.subject) + ' — ' + c.thumb.slice(0, 16) + '…';
            certSelect.appendChild(opt);
        });
        var remembered = '';
        try { remembered = localStorage.getItem('ecp_thumb') || ''; } catch (e) {}
        if (remembered) {
            var idx = certs.findIndex(function (c) { return c.thumb === thumbNorm(remembered); });
            if (idx >= 0) certSelect.value = String(idx);
        }
        actionBtn.disabled = false;
        setStatus('Найдено сертификатов: ' + certs.length + '. Выберите и нажмите кнопку.', 'ok');
    }

    function refreshCerts() {
        if (!pluginReady) return;
        setStatus('Читаю сертификаты…');
        loadCertificates().then(function (list) {
            certs = list;
            fillCerts();
        }).catch(function (e) {
            setStatus('Не удалось прочитать сертификаты: ' + (e && e.message ? e.message : e), 'err');
        });
    }

    function signNonce(cert, nonce) {
        var contentB64 = b64(new TextEncoder().encode(nonce));
        return cadesplugin.CreateObjectAsync('CAdESCOM.CPSigner').then(function (signer) {
            return Promise.resolve(signer.propset_Certificate(cert)).then(function () {
                return cadesplugin.CreateObjectAsync('CAdESCOM.CadesSignedData');
            }).then(function (data) {
                return Promise.resolve(data.propset_ContentEncoding(cadesplugin.CADESCOM_BASE64_TO_BINARY)).then(function () {
                    return data.propset_Content(contentB64);
                }).then(function () {
                    return data.SignCades(signer, cadesplugin.CADESCOM_CADES_BES, true);
                });
            });
        });
    }

    function postJson(url, body) {
        return fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, json: j }; }); });
    }

    function doAuth() {
        var idx = parseInt(certSelect.value, 10);
        var chosen = certs[idx];
        if (!chosen) { setStatus('Сертификат не выбран.', 'err'); return; }
        var payload = { mode: mode, challengeId: '', signature: '' };
        if (mode === 'register') {
            var u = document.getElementById('ecpUsername');
            var em = document.getElementById('ecpEmail');
            var a18 = document.getElementById('ecpAge18');
            var tr = document.getElementById('ecpTerms');
            var pd = document.getElementById('ecpPd');
            if (!u || !u.value.trim()) { setStatus('Введите имя пользователя.', 'err'); return; }
            if (!a18 || !a18.checked) { setStatus('Нужно подтвердить, что вам исполнилось 18 лет.', 'err'); return; }
            if (!tr || !tr.checked) { setStatus('Нужно принять Пользовательское соглашение.', 'err'); return; }
            if (!pd || !pd.checked) { setStatus('Нужно согласие на обработку персональных данных.', 'err'); return; }
            payload.username = u.value.trim();
            payload.email = em ? em.value.trim() : '';
            payload.age18 = true; payload.terms = true; payload.consent = true;
        }
        actionBtn.disabled = true;
        setStatus('Запрашиваю подпись…');
        postJson('/api/ecp/challenge', {}).then(function (res) {
            if (!res.ok || !res.json.success) throw new Error(res.json.message || 'Сервер не выдал задание');
            payload.challengeId = res.json.challengeId;
            return signNonce(chosen.cert, res.json.nonce);
        }).then(function (signature) {
            payload.signature = String(signature || '');
            setStatus('Проверяю подпись на сервере…');
            return postJson('/api/ecp/auth', payload);
        }).then(function (res) {
            if (!res.ok || !res.json.success) throw new Error(res.json.message || 'Не удалось войти');
            try {
                localStorage.setItem('ecp_thumb', chosen.thumb);
                if (res.json.token) localStorage.setItem('auth_token', res.json.token);
            } catch (e) {}
            setStatus('Готово. Открываю HYPER…', 'ok');
            window.location.replace('/');
        }).catch(function (e) {
            actionBtn.disabled = false;
            setStatus(e && e.message ? e.message : 'Ошибка входа по ЭЦП', 'err');
        });
    }

    document.querySelectorAll('.login-tab').forEach(function (tab) {
        tab.addEventListener('click', function () {
            if (tab.getAttribute('data-tab') === 'ecp') showEcpTab();
            else showPasswordTab();
        });
    });

    if (refreshBtn) refreshBtn.addEventListener('click', refreshCerts);
    if (actionBtn) actionBtn.addEventListener('click', doAuth);

    if (typeof window.cadesplugin === 'undefined') {
        pluginMissing();
        return;
    }
    Promise.resolve(window.cadesplugin).then(function () {
        pluginReady = true;
        if (panel.style.display !== 'none') refreshCerts();
        document.querySelectorAll('.login-tab').forEach(function (tab) {
            if (tab.getAttribute('data-tab') === 'ecp') {
                tab.addEventListener('click', function () { if (!certs.length) refreshCerts(); });
            }
        });
    }).catch(function () {
        pluginMissing();
    });
})();