// Показать предупреждение если SMTP не сработал
        if (sessionStorage.getItem('hyper_smtp_failed') === '1') {
            document.getElementById('smtpNotice').classList.add('visible');
            sessionStorage.removeItem('hyper_smtp_failed');
        }
