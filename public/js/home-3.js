let peerConnection = null;
    let localStream = null;
    let callPartner = '';
    let incomingOffer = null;
    let isMuted = false;
    let callStartTime = null;
    let callTimerInterval = null;

    const iceServers = { iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ]};

    function startCryptoCall() {
        if (!currentChatPartner) return;
        initiateCall(currentChatPartner);
    }

    async function initiateCall(targetUsername) {
        callPartner = targetUsername;
        try {
            localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } catch(e) {
            alert('Нет доступа к микрофону. Проверьте разрешения браузера.');
            return;
        }
        peerConnection = new RTCPeerConnection(iceServers);
        localStream.getTracks().forEach(t => peerConnection.addTrack(t, localStream));
        peerConnection.ontrack = (e) => { document.getElementById('remoteAudio').srcObject = e.streams[0]; };
        peerConnection.onicecandidate = (e) => {
            if (e.candidate) socket.emit('call_ice', { to: callPartner, candidate: e.candidate });
        };
        const offer = await peerConnection.createOffer();
        await peerConnection.setLocalDescription(offer);
        socket.emit('call_offer', { to: callPartner, offer });
        showActiveCall(callPartner, 'Ожидание ответа...');
    }

    async function acceptCall() {
        document.getElementById('incomingCallOverlay').style.display = 'none';
        try {
            localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } catch(e) { alert('Нет доступа к микрофону.'); return; }
        peerConnection = new RTCPeerConnection(iceServers);
        localStream.getTracks().forEach(t => peerConnection.addTrack(t, localStream));
        peerConnection.ontrack = (e) => { document.getElementById('remoteAudio').srcObject = e.streams[0]; };
        peerConnection.onicecandidate = (e) => {
            if (e.candidate) socket.emit('call_ice', { to: callPartner, candidate: e.candidate });
        };
        await peerConnection.setRemoteDescription(new RTCSessionDescription(incomingOffer));
        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);
        socket.emit('call_answer', { to: callPartner, answer });
        showActiveCall(callPartner, '');
        startCallTimer();
    }

    function rejectCall() {
        socket.emit('call_reject', { to: callPartner });
        document.getElementById('incomingCallOverlay').style.display = 'none';
        callPartner = ''; incomingOffer = null;
    }

    function endCall() {
        if (callPartner) socket.emit('call_end', { to: callPartner });
        cleanupCall();
    }

    function cleanupCall() {
        if (peerConnection) { peerConnection.close(); peerConnection = null; }
        if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
        document.getElementById('activeCallOverlay').style.display = 'none';
        document.getElementById('incomingCallOverlay').style.display = 'none';
        if (callTimerInterval) { clearInterval(callTimerInterval); callTimerInterval = null; }
        callPartner = ''; incomingOffer = null; isMuted = false;
        document.getElementById('btnMuteMic').style.opacity = '1';
    }

    function showActiveCall(name, status) {
        document.getElementById('activeCallName').textContent = name;
        document.getElementById('callTimer').textContent = status || '00:00';
        document.getElementById('activeCallOverlay').style.display = 'flex';
    }

    function startCallTimer() {
        callStartTime = Date.now();
        callTimerInterval = setInterval(() => {
            const secs = Math.floor((Date.now() - callStartTime) / 1000);
            const m = String(Math.floor(secs / 60)).padStart(2, '0');
            const s = String(secs % 60).padStart(2, '0');
            document.getElementById('callTimer').textContent = m + ':' + s;
        }, 1000);
    }

    function toggleMic() {
        if (!localStream) return;
        isMuted = !isMuted;
        localStream.getAudioTracks().forEach(t => t.enabled = !isMuted);
        document.getElementById('btnMuteMic').style.opacity = isMuted ? '0.4' : '1';
    }

    function toggleSpeaker() {
        const audio = document.getElementById('remoteAudio');
        audio.muted = !audio.muted;
        document.getElementById('btnMuteSpk').style.opacity = audio.muted ? '0.4' : '1';
    }

    const _addCallListeners = function() {
        socket.on('call_incoming', async ({ from, offer }) => {
            callPartner = from; incomingOffer = offer;
            document.getElementById('callerName').textContent = from;
            document.getElementById('incomingCallOverlay').style.display = 'block';
        });
        socket.on('call_answered', async ({ answer }) => {
            if (peerConnection) {
                await peerConnection.setRemoteDescription(new RTCSessionDescription(answer));
                document.getElementById('callTimer').textContent = '00:00';
                startCallTimer();
            }
        });
        socket.on('call_ice', async ({ candidate }) => {
            if (peerConnection && candidate) {
                try { await peerConnection.addIceCandidate(new RTCIceCandidate(candidate)); } catch(e) {}
            }
        });
        socket.on('call_ended', () => { cleanupCall(); });
        socket.on('call_rejected', () => {
            cleanupCall();
            const n = document.createElement('div');
            n.className = 'hyper-toast';
            n.innerHTML = '<div class="toast-avatar" style="background:#ff4d4d"><svg class="ico ico-phone-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91"/><line x1="23" y1="1" x2="1" y2="23"/></svg></div><div class="toast-body"><div class="toast-from">Звонок</div><div class="toast-msg">Звонок отклонён</div></div>';
            document.body.appendChild(n);
            setTimeout(() => n.remove(), 3000);
        });
    };

    const __origConnect = window.connectWebSockets;
    window.connectWebSockets = function(username) {
        __origConnect(username);
        _addCallListeners();
    };
