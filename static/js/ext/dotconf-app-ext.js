(function () {
  "use strict";
  var APP_ID = "conference";

  // ─────────────────────────────────────────────────────────────────────────────
  // Constants
  // ─────────────────────────────────────────────────────────────────────────────

  var PRESENCE_STATE = {
    ADDED:      "added",
    INVITED:    "invited",
    VIEWED:     "viewed",
    JOINING:    "joining",
    LISTENING:  "listening",
    AUDIO_ONLY: "audio_only",
    LIVE:       "live",
    LEFT:       "left"
  };
  
  var DOTCONF_PRESENCE_STYLES = {
    added:      { background: 'transparent', border: '2px solid #a9a0a6', color: '#faa0a6', opacity: 1,   useFrozenFrame: false },
    invited:    { background: '#b2bec3',     border: 'none',              color: '#fff',     opacity: 1,   useFrozenFrame: true  },
    viewed:     { background: '#74b9ff',     border: 'none',              color: '#fff',     opacity: 1,   useFrozenFrame: true  },
    joining:    { background: '#fdcb6e',     border: '2px solid #e17055', color: '#fff',     opacity: 1,   useFrozenFrame: true  },
    listening:  { background: '#00b894',     border: 'none',              color: '#fff',     opacity: 1,   useFrozenFrame: true  },
    audio_only: { background: '#00b894',     border: 'none',              color: '#fff',     opacity: 1,   useFrozenFrame: true  },
    live:       { background: '#00b894',     border: 'none',              color: '#fff',     opacity: 1,   useFrozenFrame: true  },
    left:       { background: '#dfe6e9',     border: 'none',              color: '#636e72',  opacity: 0.5, useFrozenFrame: false }
  };

  var DOTCONF_NAME_PALETTE = [
    '#6c5ce7', '#5f3dc4', '#4834d4', '#30336b', '#130f40',
    '#be2edd', '#c2185b', '#e84393', '#d63031', '#b33939',
    '#b71540', '#eb4d4b', '#e17055', '#cc8e35', '#827717',
    '#6c3483', '#4b6584', '#535c68', '#2d3436', '#636e72',
    '#00cec9', '#0a3d62', '#079992', '#8e44ad', '#7f8c8d'
  ];

  function _dotconfNameColor(name) {
    if (!name) return null;
    var str = name.trim().toLowerCase();
    var hash = 0;
    for (var i = 0; i < str.length; i++) {
      hash = (hash * 31 + str.charCodeAt(i)) | 0;
    }
    return DOTCONF_NAME_PALETTE[Math.abs(hash) % DOTCONF_NAME_PALETTE.length];
  }

  var VIDEO_SLOTS_BY_N = (n) => {
    if (n <= 6)  return n;
    if (n <= 12) return 4;
    return 5;                  // 13–18
  };

  var WARN_AT  = 10;
  var HARD_CAP = 18;

  var PROMOTE_MS = 200;
  var DEMOTE_MS  = 2000;
  // STICKY_MS defined in layout varants below

  // ─────────────────────────────────────────────────────────────────────────────
  // State — all ephemeral, never written to the store
  // ─────────────────────────────────────────────────────────────────────────────

  let _sseSource       = null;   // EventSource for lobby + in-call roster
  let _peerConnection  = null;   // RTCPeerConnection to Cloudflare SFU
  let _localStream     = null;   // getUserMedia result
  let _audioCtx        = null;   // WebAudio context (speaker detection + recording)
  
  var _cachedMyId = null;
  
  var _initialNegotiationDone = false; // set true after _joinDotConf's manual publish completes

  // trackId → { kind, participantDisplayID, analyser, audioLevel, promotedAt, demotedAt }
  let _tracks          = {};

  // participantDisplayID → { videoTrackId, audioTrackId, presenceState, stickyUntil }
  let _roster          = {};

  // Set of participantDisplayIDs currently occupying a video slot
  let _videoSlots      = new Set();

  // Recording
  let _mediaRecorder   = null;
  let _recordingChunks = [];     // IndexedDB in Phase 4; plain array for Phase 2 skeleton

  let _largeMeetingWarned = false;
  
  let _mySessionId        = null;   // our own Cloudflare session id
  let _myLocalTracks      = null;   // [{ trackName, mid, kind }] — our own published tracks
  let _mySpeakingSec      = 0;      // accumulated locally, written once on leave
  let _cheapLevelInterval = null;   // getStats()-based polling, runs for ALL audio tracks
  let _layoutInterval     = null;   // 200ms layout ticker
  let _videoSubscribedTier = new Set(); // participantDisplayIDs we currently hold a video pull for
  let _pinnedUntil        = new Map();  // participantDisplayID -> expiresAt (ms epoch)
  const PIN_DURATION_MS   = 20000;      // must match server's DotConfUtils.PIN_DURATION_MS
  
  var _audioLevelUpdateInterval = null; // near other module-level interval handles
  var _midToTrackName = {}; // filled from each pull response; ontrack reads it

  function _recordPulledMids(pullResp) {
    (pullResp && pullResp.tracks || []).forEach(t => {
      if (t.mid != null && t.trackName) _midToTrackName[String(t.mid)] = t.trackName;
    });
  }
  

  function _startAudioLevelUpdates() {
    if (_audioLevelUpdateInterval) return;
    _audioLevelUpdateInterval = setInterval(_updateAudioLevels, 100); // matches the comment's stated 100ms design
  }

  function _stopAudioLevelUpdates() {
    if (_audioLevelUpdateInterval) {
      clearInterval(_audioLevelUpdateInterval);
      _audioLevelUpdateInterval = null;
    }
  }


  // ─────────────────────────────────────────────────────────────────────────────
  // Identity — mirrors poll's _getPollUserId() pattern
  // ─────────────────────────────────────────────────────────────────────────────

  function _getDotConfUserId() {
    try {
      let id = localStorage.getItem("dotconf_user_id");
      if (!id) {
        id = crypto.randomUUID ? crypto.randomUUID() : _uuidv4();
        localStorage.setItem("dotconf_user_id", id);
      }
      return id;
    } catch (e) {
      try {
        let id = sessionStorage.getItem("dotconf_user_id");
        if (!id) { id = _uuidv4(); sessionStorage.setItem("dotconf_user_id", id); }
        return id;
      } catch (e2) {
        return _uuidv4();
      }
    }
  }

  function _uuidv4() {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
      var r = Math.random() * 16 | 0;
      return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }
  
  // Hide the platform's "+" (add participant) for participants, who can't add
  // anyone, and for everyone during a live call, where it would cover a tile.
  function _dotconfSyncChrome(orchestrator, inConf) {
    if (!document.getElementById('dotconf-chrome-style')) {
      var st = document.createElement('style');
      st.id = 'dotconf-chrome-style';
      // Role only means something in a show
      st.textContent = 'body.dotconf-call-page #add-modal :has(> select[name="role"]) { display: none !important; }\n' +
        '#canvas-area .dot.dotconf-producer-dot { display: none !important; }';
      document.head.appendChild(st);
    }
    var conf = inConf ? _getCurrentDotConf(orchestrator) : null;
    document.body.classList.toggle('dotconf-page', !!inConf);
    document.body.classList.toggle('dotconf-call-page', !!inConf && !_dotconfIsShow(conf));
  }

  function _dotconfSyncAddButton(orchestrator) {
    _dotconfWatchForkClicks(orchestrator);
    document.body.classList.toggle('dotconf-in-call', orchestrator._dotconfCallLive === true);
    _dotconfConsumePendingCrew(orchestrator);
    _dotconfOwnerRegister(orchestrator);
    if (!document.getElementById('dotconf-add-btn-style')) {
      var st = document.createElement('style');
      st.id = 'dotconf-add-btn-style';
      st.textContent = 'body.dotconf-hide-add .orb-add-btn { display: none !important; }';
      document.head.appendChild(st);
    }
    var inConf = orchestrator.currentApp?.id === 'conf' && orchestrator.currentPath?.length === 2;
    var hide   = inConf && (!_dotconfCanRun(orchestrator) || orchestrator._dotconfCallLive === true);
    document.body.classList.toggle('dotconf-hide-add', !!hide);
    _dotconfSyncChrome(orchestrator, inConf);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // preComputeScore — audioLevel as a render-time field (never stored)
  // ─────────────────────────────────────────────────────────────────────────────

  function preComputeScore(item, entityType, scoreField) {
    if (entityType !== "participant" || scoreField !== "audioLevel") return null;
    var entry = _roster[item.displayID];
    if (!entry) return null;
    var track = _tracks[entry.audioTrackId];
    return track ? (track.audioLevel || 0) : null;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // SSE — lobby presence and in-call roster
  // ─────────────────────────────────────────────────────────────────────────────

  var _afterLeaveTimer = null;   // the short "still watching" window after you leave a call
  function _openSSE(orchestrator, tenantId, dotconfDisplayID, participantDisplayID) {
    clearTimeout(_afterLeaveTimer); _afterLeaveTimer = null;
    if (_sseSource) { _sseSource.close(); _sseSource = null; }

    // Build SSE URL with tenantId (needed by server to varruct entity paths)
    // and participantDisplayID if we know who this person is
    var qs = new URLSearchParams({ tenantId });
    if (participantDisplayID) qs.set('participantDisplayID', participantDisplayID);
    var url = `/newauth/api/conf/sse/${dotconfDisplayID}?${qs.toString()}`;
    _sseSource = new EventSource(url);
    
    _sseSource.addEventListener('open', () => {
      // Runs on every (re)connect. If we're mid-call, re-assert live in case a long
      // outage got us marked left by the server's disconnect check.
      if (orchestrator._dotconfCallLive && _mySessionId) {
        var hasVideo = !!(_localStream && _localStream.getVideoTracks().some(t => t.enabled && t.readyState === 'live'));
        var hasAudio = !!(_localStream && _localStream.getAudioTracks().length);
        _cfApi('POST /' + dotconfDisplayID + '/participant/live?tenantId=' + tenantId,
          { sessionId: _mySessionId, hasVideo: hasVideo, hasAudio: hasAudio })
          .catch(err => console.warn('[dotconf] re-assert live failed:', err));
      }
    });

    _sseSource.addEventListener("participant.viewed", e => {
      var { participantDisplayID } = JSON.parse(e.data);
      _updateParticipantPresence(orchestrator, participantDisplayID, PRESENCE_STATE.VIEWED);
    });
    
    _sseSource.addEventListener("participant.invited", e => {
      var { participantDisplayID } = JSON.parse(e.data);
      _updateParticipantPresence(orchestrator, participantDisplayID, PRESENCE_STATE.INVITED);
    });
    
    _sseSource.addEventListener("conference.status", e => {
      var data = JSON.parse(e.data);
      var conf = _getCurrentDotConf(orchestrator);
      if (conf) {
        conf.status = data.status;
        conf.autoEndAt = 0;
      }
      if (data.status === 'ended' && orchestrator._dotconfCallLive) {
        _leaveDotConf(orchestrator);
        if (!_dotconfEndingByMe && typeof orchestrator.showNotification === 'function') {
          orchestrator.showNotification(data.reason === 'auto'
            ? 'The call ended because everyone left.'
            : 'The host ended the call.');
        }
      }
      _dotconfEndingByMe = false;
      _dotconfRenderAutoEnd(orchestrator);
      if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
      // Watching only because we just left, and now the call is over: nothing more to wait for.
      if (data.status === 'ended' && _afterLeaveTimer && !orchestrator._dotconfCallLive) {
        clearTimeout(_afterLeaveTimer); _afterLeaveTimer = null;
        var src = _sseSource;
        setTimeout(() => { if (_sseSource === src && !orchestrator._dotconfCallLive) _closeSSE(); }, 1500);
      }
    });

    _sseSource.addEventListener("conference.autoend", e => {
      var { at } = JSON.parse(e.data);
      var conf = _getCurrentDotConf(orchestrator);
      if (conf) conf.autoEndAt = at;
      _dotconfRenderAutoEnd(orchestrator);
    });

    _sseSource.addEventListener("participant.joined", e => {
      var payload = JSON.parse(e.data);
      var participantDisplayID = payload.participantDisplayID;
      var audioTrackId = payload.audioTrackId;
      var videoTrackId = payload.videoTrackId;
      var cfSessionId  = payload.cfSessionId; // requires the markJoining broadcast update above
     
      _roster[participantDisplayID] = Object.assign({}, _roster[participantDisplayID], {
        audioTrackId: audioTrackId,
        videoTrackId: videoTrackId,
        cfSessionId:  cfSessionId
      });
      _updateParticipantPresence(orchestrator, participantDisplayID, PRESENCE_STATE.JOINING);
     
      var myId = _getMyDotConfParticipantDisplayID(orchestrator);
      if (orchestrator._dotconfCallLive && participantDisplayID !== myId) {
        var conf = _getCurrentDotConf(orchestrator);
        if (conf) {
          _subscribeAudioForParticipant(orchestrator, _getTenantId(orchestrator), conf.displayID, _mySessionId, participantDisplayID)
            .catch(err => console.error('[dotconf] auto audio-subscribe on join failed:', err));
          // Video is intentionally NOT pulled here — the next _tickLayout run
          // (within 200ms) will pull it if/when this participant earns a tier.
        }
      }
    });


    _sseSource.addEventListener("participant.live", e => {
      var { participantDisplayID } = JSON.parse(e.data);
      _updateParticipantPresence(orchestrator, participantDisplayID, PRESENCE_STATE.LIVE);
    });

    _sseSource.addEventListener("participant.left", e => {
      var { participantDisplayID } = JSON.parse(e.data);
      _handlePeerLeft(orchestrator, participantDisplayID);
    });
    
    _sseSource.addEventListener("participant.screen", e => {
      _onScreenEvent(orchestrator, JSON.parse(e.data));
    });

    _sseSource.addEventListener("roster", e => {
       var payload = JSON.parse(e.data);
       var share = null;

       (payload.participants || []).forEach(p => {
         _roster[p.displayID] = Object.assign({}, _roster[p.displayID], {
           audioTrackId: p.cfAudioTrackId,
           videoTrackId: p.cfVideoTrackId,
           cfSessionId:  p.cfSessionId,
           isHost:       !!p.isHost
         });
         
         var conf  = _getCurrentDotConf(orchestrator);
         var local = conf?.participants?.find(x => x.displayID === p.displayID);
         if (local && p.presenceState && local.presenceState !== p.presenceState) {
           _updateParticipantPresence(orchestrator, p.displayID, p.presenceState);
         }

         // Remember an in-progress screen share so a late joiner picks it up.
         if (p.cfScreenTrackId) {
           share = {
             participantDisplayID: p.displayID, active: true, cfSessionId: p.cfSessionId,
             screenTrackId: p.cfScreenTrackId, screenAudioTrackId: p.cfScreenAudioTrackId || null,
             layout: p.screenLayout || 'split'
           };
         }
         
         _mediaState[p.displayID] = { micMuted: !!p.micMuted, cameraOff: !!p.cameraOff };
         
       });

       if (payload.pinned && typeof payload.pinned === 'object') {
         Object.keys(payload.pinned).forEach(pid => {
           _pinnedUntil.set(pid, payload.pinned[pid]);
         });
       }

       if (payload.mode) _dotconfSetShowMode(orchestrator, payload.mode);
       if (payload.mode === 'show') _dotconfLoadBrand(orchestrator);
       if (Array.isArray(payload.stage)) _dotconfSetShowStage(orchestrator, payload.stage);
       if ('spotlight' in payload) _dotconfSetSpotlight(payload.spotlight || null);
       if (payload.graphics) _dotconfOnGraphics(orchestrator, payload.graphics);
       if (payload.access === 'open' || payload.access === 'list') {
         var cA = _getCurrentDotConf(orchestrator);
         if (cA && cA.access !== payload.access) { cA.access = payload.access; if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar(); }
       }
       if (payload.recording) _recOnServer(orchestrator, payload.recording);
       if (payload.crew || payload.ownerRole) _dotconfOnCrew(orchestrator, payload.crew, payload.ownerRole);

       if (payload.layout) {
         _dotconfSetBubbleLayout({ shape: payload.layout.shape || null, topK: payload.layout.topK });
       }

       _rosterShare = share;
       if (orchestrator._dotconfCallLive) _dotconfResumeShare(orchestrator);
     });
    
    _sseSource.addEventListener("brand.update", () => {
      _dotconfLoadBrand(orchestrator, true);
    });

    _sseSource.addEventListener("participant.added", e => {
      var row = JSON.parse(e.data);
      var conf = _getCurrentDotConf(orchestrator);
      if (!conf || !row || !row.displayID) return;
      if (!conf.participants) conf.participants = [];
      if (conf.participants.some(p => p.displayID === row.displayID)) return;
      conf.participants.push(row);
      orchestrator.render();   // new dot on the canvas; the show layer picks them up on its next tick
    });

    _sseSource.addEventListener("participant.kept", e => {
      var d = JSON.parse(e.data), c = _getCurrentDotConf(orchestrator);
      var p = c && (c.participants || []).find(x => x.displayID === d.participantDisplayID);
      if (p) p.selfAdded = false;
    });

    _sseSource.addEventListener("graphics.update", e => {
      _dotconfOnGraphics(orchestrator, JSON.parse(e.data));
    });

    _sseSource.addEventListener("conference.access", e => {
      var d = JSON.parse(e.data), c = _getCurrentDotConf(orchestrator);
      if (c && (d.access === 'open' || d.access === 'list')) {
        c.access = d.access;
        if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
      }
    });

    _sseSource.addEventListener("stage.spotlight", e => {
      var d = JSON.parse(e.data);
      _dotconfSetSpotlight(d.participantDisplayID || null);
    });

    _sseSource.addEventListener("stage.update", e => {
      var d = JSON.parse(e.data);
      if (d.participantDisplayID) {
        _showCues.delete(d.participantDisplayID);                      // cue done or cancelled
        if (d.participantDisplayID === _cachedMyId && !d.onStage) _showCountdownCancel();
      }
      _dotconfSetShowStage(orchestrator, d.stage);
    });

    _sseSource.addEventListener("participant.details", e => {
      var d = JSON.parse(e.data);
      var conf = _getCurrentDotConf(orchestrator);
      var p = conf && (conf.participants || []).find(x => x.displayID === d.participantDisplayID);
      if (!p) return;
      p.name = d.name; p.title = d.title;
      if (_show) _show.greenSig = '';
      orchestrator.render();
    });

    _sseSource.addEventListener("crew.update", e => {
      var d = JSON.parse(e.data);
      _dotconfOnCrew(orchestrator, d.crew, null);
    });

    _sseSource.addEventListener("cue.card", e => {
      _dotconfOnCue(orchestrator, JSON.parse(e.data));
    });

    _sseSource.addEventListener("recording.update", e => {
      _recOnServer(orchestrator, JSON.parse(e.data));
    });

    _sseSource.addEventListener("stage.cue", e => {
      _dotconfOnStageCue(orchestrator, JSON.parse(e.data));
    });

    _sseSource.addEventListener("conference.layout", e => {
      var d = JSON.parse(e.data);
      _dotconfSetBubbleLayout({ shape: d.shape || null, topK: d.topK });
    });

    _sseSource.addEventListener("participant.pinned", e => {
      var { participantDisplayID, pinned, expiresAt } = JSON.parse(e.data);
      if (pinned) {
        _pinnedUntil.set(participantDisplayID, expiresAt);
      } else {
        _pinnedUntil.delete(participantDisplayID);
      }
    });

    _sseSource.addEventListener("participant.snapshot", e => {
      var s = JSON.parse(e.data);
      if (s.cleared) { _dotconfDropSnapshot(s.participantDisplayID); _dotconfRenderPreviews(orchestrator); return; }
      if (orchestrator._dotconfCallLive || !_dotconfIsViewer(orchestrator)) return;
      _dotconfFetchSnapshot(orchestrator, s.participantDisplayID);
    });
    
    _sseSource.addEventListener("recording.consent.request", e => {
      _showConsentBanner(orchestrator);
    });
    
    _sseSource.addEventListener("participant.media", e => {
      var m = JSON.parse(e.data);
      _mediaState[m.participantDisplayID] = { micMuted: !!m.micMuted, cameraOff: !!m.cameraOff };
      _dotconfRefreshTileLabel(m.participantDisplayID);
      _dotconfRefreshCard(orchestrator, m.participantDisplayID);
    });

    _sseSource.addEventListener("participant.removed", e => {
      _dotconfHandleRemoved(orchestrator, JSON.parse(e.data).participantDisplayID);
    });

    _sseSource.onerror = () => {
      // EventSource reconnects automatically; log for diagnostics only
      console.warn("[dotconf] SSE error — browser will retry");
    };
    
    _dotconfRenderAutoEnd(orchestrator);
  }

  function _closeSSE() {
    if (_sseSource) { _sseSource.close(); _sseSource = null; }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Presence helpers
  // ─────────────────────────────────────────────────────────────────────────────

  function _updateParticipantPresence(orchestrator, participantDisplayID, state) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !conf.participants) return;
    var p = conf.participants.find(p => p.displayID === participantDisplayID);
    if (!p) return;
    p.presenceState = state;
    // Lightweight in-place update — do NOT call orchestrator.render(), which
    // destroys and rebuilds every dot on the canvas (exit-animates, wipes
    // canvas.innerHTML, repaints from the generic engagement-scoring loop).
    // This was causing a full canvas rebuild on every presence SSE message.
    if (typeof orchestrator.dotconfApplyStaticPresenceStyles === 'function') {
      orchestrator.dotconfApplyStaticPresenceStyles(orchestrator);
    }
  }

  function _applyRoster(orchestrator, participants) {
    // Full roster snapshot from SSE — sync _roster and re-render
    participants.forEach(p => {
      _roster[p.displayID] = _roster[p.displayID] || {};
      Object.assign(_roster[p.displayID], p);
    });
    orchestrator.render();
  }

  function _handlePeerLeft(orchestrator, participantDisplayID) {
    var entry = _roster[participantDisplayID];
    if (entry) {
      _videoSlots.delete(participantDisplayID);
      // Close subscribed tracks for this peer
      if (entry.audioTrackId) delete _tracks[entry.audioTrackId];
      if (entry.videoTrackId) delete _tracks[entry.videoTrackId];
      delete _roster[participantDisplayID];
    }
    _updateParticipantPresence(orchestrator, participantDisplayID, PRESENCE_STATE.LEFT);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Join flow — Phase 2 skeleton
  // These methods will be fleshed out in Phase 2 when RTCPeerConnection
  // and Cloudflare SFU proxy endpoints are ready.
  // ─────────────────────────────────────────────────────────────────────────────


  function _stopAllMedia() {
    console.log('[diag] _stopAllMedia called, _localStream:', _localStream,
          _localStream?.getTracks().map(t => ({ kind: t.kind, readyState: t.readyState })));
    _dotconfScreenTeardown(); // the peer connection is closing anyway; the server clears the share on markLeft
    if (_localStream) {
      _localStream.getTracks().forEach(t => t.stop());
      _localStream = null;
    }
    if (_peerConnection) {
      _peerConnection.close();
      _peerConnection = null;
    }
    if (_audioCtx) {
      _audioCtx.close();
      _audioCtx = null;
    }
    _tracks  = {};
    _roster  = {};
    _videoSlots = new Set();
  }
  
  // ── Invite ──────────────────────────────────────────────────────────────────
  // Host only. Always available once the conference has participants: people
  // not invited yet come first, people already invited can be sent it again.
  // Emails/phones typed into the modal are saved back to the participant.

  var DOTCONF_INVITABLE_STATES = ['added', 'invited', 'viewed', 'left'];

  function _dotconfShouldShowInviteButton(orchestrator) {
    return _dotconfCanRun(orchestrator);   // the People & invites dialog is the front door, even with nobody added
  }

  // Not the owner's own row, and not me.
  function _dotconfInvitable(orchestrator, p) {
    var me = _cachedMyId || _getMyDotConfParticipantDisplayID(orchestrator);
    return p.displayID !== _dotconfOwnerPid(orchestrator) && p.displayID !== me;
  }

  function _dotconfHandleInviteClick(orchestrator) {
    _renderDotConfInviteModal(orchestrator);
  }

  function _dotconfPendingParticipants(orchestrator) {
    var conf = _getCurrentDotConf(orchestrator);
    return (conf?.participants || []).filter(
      p => _dotconfInvitable(orchestrator, p) && p.presenceState === PRESENCE_STATE.ADDED
    );
  }

  // Everyone an invite makes sense for: not the host or producer, and not in the call right now.
  function _dotconfInvitableParticipants(orchestrator) {
    var conf = _getCurrentDotConf(orchestrator);
    return (conf?.participants || []).filter(p =>
      _dotconfInvitable(orchestrator, p) && DOTCONF_INVITABLE_STATES.includes(p.presenceState || 'added'));
  }

  async function _dotconfMarkInvited(orchestrator, ids) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !ids.length) return 0;
    var tenantId = _getTenantId(orchestrator);
    var resp = await _cfApi(
      'POST /' + conf.displayID + '/participant/invite?tenantId=' + tenantId,
      { participantDisplayIDs: ids }
    );
    // The server only moves "added" → "invited"; mirror that locally.
    ids.forEach(id => {
      var p = (conf.participants || []).find(x => x.displayID === id);
      if (p && (p.presenceState || 'added') === PRESENCE_STATE.ADDED) {
        _updateParticipantPresence(orchestrator, id, PRESENCE_STATE.INVITED);
      }
    });
    return (resp && resp.invited) || 0;
  }

  // Save an email/phone typed in the modal back to the participant (host only, server-checked).
  async function _dotconfSaveContact(orchestrator, p, email, phone) {
    email = (email || '').trim();
    phone = (phone || '').trim();
    if (email === (p.contactemail || '') && phone === (p.contactphone || '')) return;
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    try {
      await _cfApi(
        'POST /' + conf.displayID + '/participant/contact?tenantId=' + _getTenantId(orchestrator),
        { participantDisplayID: p.displayID, contactemail: email, contactphone: phone }
      );
      p.contactemail = email;
      p.contactphone = phone;
    } catch (e) {
      console.error('[dotconf] save contact failed for', p.name, e);
    }
  }

  // Name to show as the inviter: the host's own name, never an ID.
  function _dotconfHostName(orchestrator) {
    var conf = _getCurrentDotConf(orchestrator);
    var hostRow = (conf?.participants || []).find(p => p.isHost);
    return (hostRow && hostRow.name) ||
           orchestrator.data?.items?.[0]?.entityType === 'host' && orchestrator.data.items[0].name ||
           orchestrator.currentPath?.[0]?.shortName ||
           'Your host';
  }

  async function _dotconfEmailInvite(orchestrator, p, address, confUrl) {
    var conf = _getCurrentDotConf(orchestrator);
    // 4th argument: extra template variables (needs the orchestrator change that
    // accepts it). {{participantName}} and {{conferenceName}} are used by
    // dotconf-appschema.json's subtenantNotification.
    return orchestrator.sendSubtenantNotificationEmail(
      Object.assign({}, p, { contactemail: address }),
      _dotconfHostName(orchestrator),
      confUrl,
      { participantName: p.name || '', conferenceName: (conf && conf.name) || 'a conference' }
    );
  }

  // How invite emails are sent: 'newauth' (server sends) or 'mine' (opens the
  // host's own mail app, so it comes from their address). Remembered per browser.
  var INVITE_SENDER_KEY = 'dotconf_invite_sender';
  function _dotconfInviteSender() {
    try { return localStorage.getItem(INVITE_SENDER_KEY) === 'mine' ? 'mine' : 'newauth'; }
    catch (e) { return 'newauth'; }
  }
  function _dotconfSetInviteSender(v) {
    try { localStorage.setItem(INVITE_SENDER_KEY, v); } catch (e) { /* not remembered */ }
  }

  // Open the host's mail app with the invite written. One recipient → "To" and a
  // personal greeting; several → everyone in BCC so addresses aren't shared.
  function _dotconfMailFromMyAccount(orchestrator, recipients, confUrl) {
    var conf  = _getCurrentDotConf(orchestrator);
    var cname = (conf && conf.name) || 'a call';
    var host  = _dotconfHostName(orchestrator);
    var one   = recipients.length === 1;
    var subject = "You're invited to " + cname;
    var body = (one ? 'Hi ' + (recipients[0].name || 'there') + ',' : 'Hi,') + '\n\n' +
      "You're invited to join " + cname + '. Open this link when you\'re ready — no account needed:\n' +
      confUrl + '\n\n' + host;
    var addrs = recipients.map(r => r.address).join(',');
    var href = 'mailto:' + (one ? encodeURIComponent(addrs) + '?' : '?bcc=' + encodeURIComponent(addrs) + '&') +
      'subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
    window.location.href = href;
  }

  async function _renderDotConfInviteModal(orchestrator, opts) {
    var crewPeople = _dotconfInvitableParticipants(orchestrator)
      .filter(p => _dotconfRoleOf(orchestrator, p.displayID) !== 'guest' && !_crewKeys[p.displayID]);
    try {
      await Promise.all(crewPeople.map(p => _dotconfCrewKey(orchestrator, p.displayID, _dotconfRoleOf(orchestrator, p.displayID), { link: false })));
    } catch (e) {
      console.error('[dotconf] fetching host / producer links failed:', e);
      _showError('Could not get the host / producer links — check the server log for “[dotconf]” messages about the signing key.');
    }
    _renderDotConfInviteModalNow(orchestrator, opts);
  }

  // ── People & invites ────────────────────────────────────────────────────────
  // The one place for getting people in: who can join (open / guest list), the
  // link, adding a person (email or mobile, role), and everyone's invite status.
  // Opened by Invite, and by + (then it starts on "Add a person").

  function _dotconfAccessOf(conf) {
    return conf && (conf.access === 'open' || conf.access === 'list') ? conf.access
      : (_dotconfIsOpenConference(conf) ? 'open' : 'list');
  }

  async function _dotconfSetAccess(orchestrator, access) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_dotconfCanRun(orchestrator)) return false;
    var was = conf.access;
    conf.access = access;
    if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
    try {
      await _cfApi('POST /' + conf.displayID + '/access?tenantId=' + _getTenantId(orchestrator), { access: access });
      return true;
    } catch (e) {
      console.error('[dotconf] set access failed:', e);
      conf.access = was;
      if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
      _showError('Could not change who can join — please try again.');
      return false;
    }
  }

  function _dotconfIsPhoneDevice() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
           (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  }

  // People added (with an email or mobile) who haven't had their invite yet — the Invite badge.
  function _dotconfWaitingCount(orchestrator) {
    var conf = _getCurrentDotConf(orchestrator);
    return (conf?.participants || []).filter(p => _dotconfInvitable(orchestrator, p) && !p.selfAdded &&
      (p.presenceState || 'added') === PRESENCE_STATE.ADDED &&
      ((p.contactemail || '').trim() || (p.contactphone || '').trim())).length;
  }

  function _dotconfInviteText(conf, link) {
    return "You're invited to " + ((conf && conf.name) || 'a show') + ' — join here: ' + link;
  }
  function _dotconfOpenSms(number, text) {
    var n = String(number || '').replace(/[^\d+]/g, '');
    window.location.href = 'sms:' + n + '?&body=' + encodeURIComponent(text);   // "?&body" works on iOS and Android
  }

  var DCP_SVG = {
    globe: '<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"></path>',
    lock:  '<rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path>',
    share: '<path d="M12 15V3M7 8l5-5 5 5"></path><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"></path>',
    copy:  '<rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15V5a2 2 0 0 1 2-2h10"></path>',
    chat:  '<path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"></path>',
    sms:   '<rect x="3" y="5" width="18" height="12" rx="3"></rect><path d="M8 21l3-4"></path>',
    down:  '<path d="M6 9l6 6 6-6"></path>',
    x:     '<path d="M6 6l12 12M18 6L6 18"></path>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6"></path><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"></path><path d="M9 7V4h6v3"></path>'
  };
  function _dcpIcon(name, size) {
    return '<svg width="' + (size || 15) + '" height="' + (size || 15) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + DCP_SVG[name] + '</svg>';
  }

  function _dotconfPeopleStyle() {
    if (document.getElementById('dotconf-people-css')) return;
    var st = document.createElement('style');
    st.id = 'dotconf-people-css';
    st.textContent = [
      '#dotconf-invite-modal{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2000;display:flex;align-items:flex-start;justify-content:center;padding:28px 16px;box-sizing:border-box;overflow:auto;font-family:inherit}',
      '#dotconf-invite-modal .dcp{background:#fff;border-radius:16px;width:100%;max-width:620px;display:flex;flex-direction:column;box-shadow:0 20px 50px rgba(0,0,0,.28);color:#212529;margin:auto 0}',
      '#dotconf-invite-modal .dcp-head{padding:20px 24px 12px;display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '#dotconf-invite-modal h2{margin:0;font-size:18px;font-weight:700}',
      '#dotconf-invite-modal h3{margin:0;font-size:13px;font-weight:600;color:#495057}',
      '#dotconf-invite-modal .x{width:36px;height:36px;border:none;border-radius:8px;background:#fff;color:#868e96;display:flex;align-items:center;justify-content:center;cursor:pointer}',
      '#dotconf-invite-modal .sec{padding:2px 24px 16px;display:flex;flex-direction:column;gap:10px}',
      '#dotconf-invite-modal .who{display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
      '#dotconf-invite-modal .seg{display:inline-flex;padding:3px;border-radius:10px;background:#f1f3f5}',
      '#dotconf-invite-modal .seg button{height:32px;display:inline-flex;align-items:center;justify-content:center;gap:7px;padding:0 12px;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;background:transparent;color:#5c636a}',
      '#dotconf-invite-modal .seg button[aria-checked="true"]{background:#fff;color:#212529;box-shadow:0 1px 3px rgba(0,0,0,.14)}',
      '#dotconf-invite-modal .rule{margin:0;font-size:13px;color:#495057;line-height:1.45}',
      '#dotconf-invite-modal .link{display:flex;gap:8px;align-items:center}',
      '#dotconf-invite-modal .link code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:#495057;background:#f8f9fa;border:1px solid #e9ecef;border-radius:8px;padding:9px 10px}',
      '#dotconf-invite-modal .btn{height:36px;padding:0 14px;border-radius:8px;border:1px solid #ced4da;background:#fff;color:#343a40;font-size:13px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:7px;flex:none}',
      '#dotconf-invite-modal .btn.primary{border-color:#4c6ef5;background:#4c6ef5;color:#fff;font-weight:700}',
      '#dotconf-invite-modal .btn.sent{border-color:#b2f2bb;background:#ebfbee;color:#2b8a3e}',
      '#dotconf-invite-modal .btn:disabled{border-color:#adb5bd;background:#adb5bd;color:#fff;cursor:default}',
      '#dotconf-invite-modal .split{position:relative;display:flex;flex:none}',
      '#dotconf-invite-modal .split .btn:first-child{border-radius:8px 0 0 8px}',
      '#dotconf-invite-modal .split .caret{border-radius:0 8px 8px 0;border-left:none;width:34px;padding:0}',
      '#dotconf-invite-modal .menu{position:absolute;right:0;top:42px;z-index:5;width:230px;padding:6px;border-radius:12px;background:#fff;border:1px solid #dee2e6;box-shadow:0 12px 32px rgba(33,37,41,.16);display:flex;flex-direction:column;gap:2px}',
      '#dotconf-invite-modal .menu button{height:38px;display:flex;align-items:center;gap:10px;padding:0 10px;border:none;border-radius:8px;background:#fff;color:#343a40;font-size:13px;text-align:left;cursor:pointer}',
      '#dotconf-invite-modal .menu button:hover{background:#f8f9fa}',
      '#dotconf-invite-modal .share-big{height:46px;border-radius:12px;font-size:15px;width:100%}',
      '#dotconf-invite-modal .add{margin:0 12px;padding:12px;border-radius:12px;display:flex;flex-direction:column;gap:10px;border:2px solid #f1f3f5}',
      '#dotconf-invite-modal .add.focus{border-color:#4c6ef5;background:#f8f9ff}',
      '#dotconf-invite-modal .add-top{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '#dotconf-invite-modal .csv{border:none;background:none;color:#4c6ef5;font-size:12px;font-weight:600;cursor:pointer;padding:4px}',
      '#dotconf-invite-modal .fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}',
      '#dotconf-invite-modal .fields input{height:38px;box-sizing:border-box;border:1px solid #ced4da;border-radius:8px;padding:0 12px;font-size:14px;min-width:0;font-family:inherit}',
      '#dotconf-invite-modal .fields input:focus{outline:none;border-color:#4c6ef5;box-shadow:0 0 0 3px rgba(76,110,245,.2)}',
      '#dotconf-invite-modal .add-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '#dotconf-invite-modal .note{margin:0;font-size:12px;color:#5c636a}',
      '#dotconf-invite-modal .err{margin:0;font-size:12px;color:#c92a2a;min-height:0}',
      '#dotconf-invite-modal .list{padding:12px 24px 6px;display:flex;flex-direction:column}',
      '#dotconf-invite-modal .row{display:flex;align-items:center;gap:12px;padding:9px 0;border-bottom:1px solid #f8f9fa}',
      '#dotconf-invite-modal .av{width:34px;height:34px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff}',
      '#dotconf-invite-modal .who2{all:unset;cursor:pointer;flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;border-radius:6px}',
      '#dotconf-invite-modal .who2:hover .nm span:first-child{text-decoration:underline}',
      '#dotconf-invite-modal .who2:focus-visible{outline:2px solid #4c6ef5;outline-offset:2px}',
      '#dotconf-invite-modal .nm{display:flex;align-items:center;gap:7px;min-width:0}',
      '#dotconf-invite-modal .nm span:first-child{font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#dotconf-invite-modal .chip{flex:none;font-size:10px;font-weight:700;letter-spacing:.06em;border-radius:999px;padding:2px 7px}',
      '#dotconf-invite-modal .st{font-size:12px}',
      '#dotconf-invite-modal .icon{width:38px;padding:0}',
      '#dotconf-invite-modal .trash{color:#868e96;border-color:#e9ecef}',
      '#dotconf-invite-modal .trash:hover{color:#c92a2a;border-color:#ffc9c9;background:#fff5f5}',
      '#dotconf-invite-modal .trash:disabled{background:#fff;border-color:#f1f3f5;color:#ced4da;cursor:default}',
      '#dotconf-invite-modal .btn.danger{border-color:#e03131;background:#e03131;color:#fff;font-weight:700}',
      '#dotconf-invite-modal .grp{display:flex;align-items:center;gap:8px;padding:12px 0 4px}',
      '#dotconf-invite-modal .grp-t{border:none;background:none;padding:4px 0;display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:#495057;cursor:pointer}',
      '#dotconf-invite-modal .grp-t svg{transform:rotate(-90deg);transition:transform .15s}',
      '#dotconf-invite-modal .grp-t[aria-expanded="true"] svg{transform:none}',
      '#dotconf-invite-modal .grp-confirm{display:flex;flex-direction:column;gap:8px;padding:10px 12px;margin:4px 0 6px;border-radius:10px;background:#fff5f5;border:1px solid #ffc9c9;font-size:13px;color:#7a1f1f}',
      '#dotconf-invite-modal .grp-rm{border:none;background:none;color:#c92a2a;font-size:12.5px;font-weight:600;cursor:pointer;padding:4px}',
      '#dotconf-invite-modal .foot{padding:12px 24px;border-top:1px solid #f1f3f5;display:flex;align-items:center;justify-content:flex-end;gap:10px;background:#fcfcfd;border-radius:0 0 16px 16px}',
      '#dotconf-invite-modal .empty{font-size:13px;color:#5c636a;padding:6px 0 10px}',
      '#dotconf-invite-modal button:focus-visible,#dotconf-invite-modal input:focus-visible{outline:2px solid #4c6ef5;outline-offset:1px}',
      // Phones: full-screen sheet, bigger targets, stacked controls
      '@media (max-width:560px){' +
        '#dotconf-invite-modal{padding:0;align-items:stretch}' +
        '#dotconf-invite-modal .dcp{max-width:none;border-radius:0;min-height:100%;margin:0}' +
        '#dotconf-invite-modal .dcp-head{padding:10px 8px 8px 16px;border-bottom:1px solid #f1f3f5}' +
        '#dotconf-invite-modal .sec{padding:14px 16px 16px}' +
        '#dotconf-invite-modal .who h3{display:none}' +
        '#dotconf-invite-modal .seg{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));width:100%;border-radius:12px}' +
        '#dotconf-invite-modal .seg button{height:44px;border-radius:10px}' +
        '#dotconf-invite-modal .add{background:#f8f9fa;border-color:#f8f9fa}' +
        '#dotconf-invite-modal .fields{grid-template-columns:1fr}' +
        '#dotconf-invite-modal .fields input{height:44px;font-size:16px;background:#fff}' +
        '#dotconf-invite-modal .add-row .seg{width:100%;grid-template-columns:repeat(3,minmax(0,1fr))}' +
        '#dotconf-invite-modal .add-row .btn{width:100%;height:44px}' +
        '#dotconf-invite-modal .list{padding:14px 16px 8px}' +
        '#dotconf-invite-modal .btn{height:38px}' +
        '#dotconf-invite-modal .foot{position:sticky;bottom:0;padding:10px 16px 16px;border-radius:0}' +
        '#dotconf-invite-modal .foot .btn{width:100%;height:46px;border-radius:12px}' +
      '}'
    ].join('\n');
    document.head.appendChild(st);
  }

  function _renderDotConfInviteModalNow(orchestrator, opts) {
    opts = opts || {};
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    _dotconfPeopleStyle();
    var notify = msg => typeof orchestrator.showNotification === 'function' && orchestrator.showNotification(msg);
    var show = _dotconfIsShow(conf);
    var linkFor = p => _dotconfLinkFor(orchestrator, p);
    var roleOf  = p => _dotconfRoleOf(orchestrator, p.displayID);
    var inCall  = p => DOTCONF_IN_CALL.includes(p.presenceState);
    var stateOf = p => inCall(p) ? 'incall' : (p.presenceState || 'added') === PRESENCE_STATE.ADDED ? 'new' : 'invited';
    var onPhone = _dotconfIsPhoneDevice();
    var canShare = onPhone && typeof navigator.share === 'function';
    var sentNow = new Set(), sharedNow = new Set();
    var linkCrew = p => { var r = roleOf(p); if (r !== 'guest') _dotconfCrewKey(orchestrator, p.displayID, r, { link: true }).catch(() => {}); };
    var everyone = () => (conf.participants || []).filter(p => _dotconfInvitable(orchestrator, p));

    document.getElementById('dotconf-invite-modal')?.remove();
    var overlay = document.createElement('div');
    overlay.id = 'dotconf-invite-modal';
    overlay.innerHTML =
      '<div class="dcp" role="dialog" aria-modal="true" aria-labelledby="dcp-title">' +
        '<div class="dcp-head"><h2 id="dcp-title">People &amp; invites</h2><button type="button" class="x" aria-label="Close">' + _dcpIcon('x', 18) + '</button></div>' +
        '<section class="sec">' +
          '<div class="who"><h3 id="dcp-who">Who can join</h3><div class="seg mode" role="radiogroup" aria-labelledby="dcp-who">' +
            '<button type="button" role="radio" data-v="open">' + _dcpIcon('globe') + 'Anyone with the link</button>' +
            '<button type="button" role="radio" data-v="list">' + _dcpIcon('lock') + 'Only people I add</button>' +
          '</div></div>' +
          '<p class="rule"></p>' +
          '<div class="link"></div>' +
        '</section>' +
        '<section class="add" aria-labelledby="dcp-add">' +
          '<div class="add-top"><h3 id="dcp-add">Add a person</h3>' + (opts.onImportCsv ? '<button type="button" class="csv">Import a CSV</button>' : '') + '</div>' +
          '<div class="fields">' +
            '<input type="text" class="nm-in" aria-label="Name" placeholder="Name" autocomplete="off" maxlength="60">' +
            '<input type="text" class="ct-in" aria-label="Email or mobile number (optional)" placeholder="Email or mobile (optional)" autocomplete="off" inputmode="email" maxlength="120">' +
          '</div>' +
          '<div class="add-row">' +
            (show ? '<div class="seg role" role="radiogroup" aria-label="Role">' +
              '<button type="button" role="radio" data-v="guest">Guest</button><button type="button" role="radio" data-v="host">Host</button><button type="button" role="radio" data-v="producer">Producer</button></div>' : '') +
            '<span style="flex:1"></span><button type="button" class="btn primary go">Add</button>' +
          '</div>' +
          '<p class="note" hidden></p><p class="err" role="alert"></p>' +
        '</section>' +
        '<section class="list" aria-labelledby="dcp-list"><h3 id="dcp-list" style="padding:4px 0"></h3><div class="rows"></div></section>' +
        '<div class="foot"><button type="button" class="btn primary all"></button></div>' +
      '</div>';

    var $ = sel => overlay.querySelector(sel);
    var close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
    var onKey = e => { if (e.key === 'Escape') { if ($('.menu')) { $('.menu').remove(); return; } close(); } };
    document.addEventListener('keydown', onKey);
    $('.x').onclick = close;
    overlay.addEventListener('click', e => {
      if (e.target === overlay) close();
      else if ($('.menu') && !e.target.closest('.split')) $('.menu').remove();
      if ((armedRemove || armedAll) && !e.target.closest('.btn.danger') && !e.target.closest('.grp-confirm')) { armedRemove = null; armedAll = false; paintList(); }
    });
    if ($('.csv')) $('.csv').onclick = () => { close(); opts.onImportCsv(); };

    // ── Who can join ──
    function paintMode() {
      var mode = _dotconfAccessOf(conf), n = everyone().length;
      overlay.querySelectorAll('.mode button').forEach(b => b.setAttribute('aria-checked', b.dataset.v === mode ? 'true' : 'false'));
      $('.rule').textContent = mode === 'open'
        ? 'Anyone with the link can join. People you add are recognised by their name.'
        : (n ? 'Only the ' + n + (n === 1 ? ' person' : ' people') + ' below can join. Anyone else can ask to be let in.'
             : 'Only people you add can join. Anyone else can ask to be let in.');
      $('#dcp-list').textContent = 'People you’ve added · ' + everyone().filter(p => !p.selfAdded).length;
    }
    overlay.querySelectorAll('.mode button').forEach(b => b.onclick = async () => {
      if (_dotconfAccessOf(conf) === b.dataset.v) return;
      await _dotconfSetAccess(orchestrator, b.dataset.v);
      paintMode();
    });

    // ── The link ──
    var guestUrl = _dotconfGuestUrl(orchestrator);
    var linkBox = $('.link');
    if (canShare) {
      linkBox.innerHTML = '<button type="button" class="btn primary share-big">' + _dcpIcon('share', 18) + '<span>Share link</span></button>';
      linkBox.firstChild.onclick = async () => {
        try { await navigator.share({ title: conf.name || 'Invitation', text: "You're invited to " + (conf.name || 'a show'), url: guestUrl }); }
        catch (e) { if (!e || e.name !== 'AbortError') _showError('Could not open sharing.'); }
      };
    } else {
      linkBox.innerHTML = '<code></code><div class="split"><button type="button" class="btn copy">Copy link</button>' +
        '<button type="button" class="btn caret" aria-haspopup="menu" aria-expanded="false" aria-label="More ways to send the link">' + _dcpIcon('down', 14) + '</button></div>';
      linkBox.querySelector('code').textContent = guestUrl.replace(/^https?:\/\//, '');
      var copyBtn = linkBox.querySelector('.copy'), caret = linkBox.querySelector('.caret');
      var copyIt = async () => {
        try { await navigator.clipboard.writeText(guestUrl); copyBtn.textContent = 'Copied'; setTimeout(() => { copyBtn.textContent = 'Copy link'; }, 1400); }
        catch (e) { _showError('Could not copy the link.'); }
      };
      copyBtn.onclick = copyIt;
      caret.onclick = () => {
        if ($('.menu')) { $('.menu').remove(); caret.setAttribute('aria-expanded', 'false'); return; }
        var m = document.createElement('div');
        m.className = 'menu'; m.setAttribute('role', 'menu');
        [['copy', 'Copy link', copyIt],
         ['chat', 'Send via WhatsApp', () => window.open('https://wa.me/?text=' + encodeURIComponent(_dotconfInviteText(conf, guestUrl)), '_blank', 'noopener')],
         ['sms', 'Send as a text message', () => _dotconfOpenSms('', _dotconfInviteText(conf, guestUrl))]].forEach(([ic, label, fn]) => {
          var it = document.createElement('button');
          it.type = 'button'; it.setAttribute('role', 'menuitem');
          it.innerHTML = _dcpIcon(ic, 16) + '<span></span>';
          it.querySelector('span').textContent = label;
          it.onclick = () => { m.remove(); caret.setAttribute('aria-expanded', 'false'); fn(); };
          m.appendChild(it);
        });
        linkBox.querySelector('.split').appendChild(m);
        caret.setAttribute('aria-expanded', 'true');
        m.querySelector('button').focus();
      };
    }

    // ── Add a person ──
    var role = 'guest';
    var nameIn = $('.nm-in'), ctIn = $('.ct-in'), goBtn = $('.go'), note = $('.note'), err = $('.err');
    var kind = v => /.+@.+\..+/.test(v) ? 'email' : (v.replace(/[^\d]/g, '').length >= 7 ? 'phone' : '');
    function paintAdd() {
      var k = kind(ctIn.value.trim());
      goBtn.textContent = k === 'email' ? 'Add & email invite' : k === 'phone' ? 'Add & text invite' : 'Add';
      goBtn.disabled = nameIn.value.trim().length < 2;
      overlay.querySelectorAll('.role button').forEach(b => b.setAttribute('aria-checked', b.dataset.v === role ? 'true' : 'false'));
      note.hidden = role === 'guest';
      note.textContent = role === 'host' ? 'Hosts get their own private link.' : 'Producers get their own private link.';
    }
    nameIn.oninput = () => { err.textContent = ''; paintAdd(); };
    ctIn.oninput = () => { err.textContent = ''; paintAdd(); };
    overlay.querySelectorAll('.role button').forEach(b => b.onclick = () => { role = b.dataset.v; paintAdd(); });
    var submitAdd = async () => {
      var name = nameIn.value.trim(), contact = ctIn.value.trim(), k = kind(contact);
      if (name.length < 2) { err.textContent = 'Enter a name.'; nameIn.focus(); return; }
      if (contact && !k) { err.textContent = 'That doesn’t look like an email address or a mobile number.'; ctIn.focus(); return; }
      goBtn.disabled = true; goBtn.textContent = 'Adding…';
      try {
        await pinAccess();
        var body = { name: name, title: '', contactemail: k === 'email' ? contact : '', contactphone: k === 'phone' ? contact : '', role: show ? role : 'guest' };
        var row = await _cfApi('POST /' + conf.displayID + '/participant/add?tenantId=' + _getTenantId(orchestrator), body);
        if (!conf.participants) conf.participants = [];
        var p = conf.participants.find(x => x.displayID === row.displayID);
        if (!p) { p = row; conf.participants.push(row); }
        if (!p.contactemail && body.contactemail) p.contactemail = body.contactemail;   // in case the reply leaves them out
        if (!p.contactphone && body.contactphone) p.contactphone = body.contactphone;
        if (body.role !== 'guest') {
          _crewRoles[p.displayID] = body.role; _dotconfApplyRoles(orchestrator);
          await _dotconfCrewKey(orchestrator, p.displayID, body.role, { link: false });
        }
        nameIn.value = ''; ctIn.value = ''; role = 'guest';
        orchestrator.render();
        if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
        if (k === 'email') await sendEmail(p, null);
        else if (k === 'phone') sendText(p);
        else notify(name + ' added.');
      } catch (ex) {
        console.error('[dotconf] add participant failed:', ex);
        err.textContent = 'Could not add — please try again.';
      }
      paintAdd(); paintMode(); paintList();
      nameIn.focus();
    };
    goBtn.onclick = submitAdd;
    [nameIn, ctIn].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submitAdd(); } }));

    // Older conferences decide "open" by whether anyone was added. Before changing
    // the list, store the current answer so adding or keeping someone can't flip it.
    async function pinAccess() {
      if (conf.access !== 'open' && conf.access !== 'list') await _dotconfSetAccess(orchestrator, _dotconfAccessOf(conf));
    }

    // ── Removing / keeping ──
    async function removeOne(p) {
      await _cfApi('POST /' + conf.displayID + '/participant/remove?tenantId=' + _getTenantId(orchestrator), { participantDisplayID: p.displayID });
      _dotconfHandleRemoved(orchestrator, p.displayID);
    }
    async function keepOne(p, btn) {
      btn.disabled = true;
      try {
        await pinAccess();
        await _cfApi('POST /' + conf.displayID + '/participant/keep?tenantId=' + _getTenantId(orchestrator), { participantDisplayID: p.displayID });
        p.selfAdded = false;
        notify((p.name || 'They') + ' moved to your list.');
      } catch (e) {
        console.error('[dotconf] keep failed:', e);
        _showError('Could not keep ' + (p.name || 'them') + ' — please try again.');
      }
      paintMode(); paintList();
    }
    var armedRemove = null;   // the row whose trash was pressed once
    var armedAll = false;     // "Remove all" pressed once
    var selfOpen = false;

    // ── Sending ──
    async function markInvited(p) {
      if (stateOf(p) !== 'new') return;
      try { await _dotconfMarkInvited(orchestrator, [p.displayID]); } catch (e) { console.error('[dotconf] mark invited failed:', e); }
    }
    async function sendEmail(p, btn) {
      if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
      try {
        await _dotconfEmailInvite(orchestrator, p, p.contactemail, await _dotconfEnsureLink(orchestrator, p));
        await markInvited(p);
        linkCrew(p);
        sentNow.add(p.displayID);
      } catch (e) {
        if (e && e.message === 'no-crew-key') _dotconfCrewLinkError(e);
        else { console.error('[dotconf] invite email failed for', p.name, e); _showError('Could not email ' + (p.name || 'them') + '.'); }
      }
      paintList();
    }
    async function sendText(p) {
      var link;
      try { link = await _dotconfEnsureLink(orchestrator, p); } catch (e) { _dotconfCrewLinkError(e); return; }
      _dotconfOpenSms(p.contactphone, _dotconfInviteText(conf, link));   // opens the messaging app
      sharedNow.add(p.displayID);
      markInvited(p).then(() => { linkCrew(p); paintList(); });
    }
    async function shareOne(p, btn) {
      var link;
      try { link = await _dotconfEnsureLink(orchestrator, p); } catch (e) { _dotconfCrewLinkError(e); return; }
      try {
        if (canShare) await navigator.share({ title: conf.name || 'Invitation', text: "You're invited to " + (conf.name || 'a show'), url: link });
        else await navigator.clipboard.writeText(link);
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        _showError('Could not copy the link.');
        return;
      }
      sharedNow.add(p.displayID);
      if (!canShare) notify((p.name || 'Their') + '’s link copied.');
      await markInvited(p);
      linkCrew(p);
      paintList();
    }

    // ── The list ──
    var AVATARS = ['#7950f2', '#1c7ed6', '#0ca678', '#e8590c', '#d6336c', '#2b8a3e', '#5c7cfa'];
    var colourOf = p => _dotconfNameColor(p.name || '') || AVATARS[(p.name || '').length % AVATARS.length];
    var order = { new: 0, invited: 1, incall: 2 };
    function rowFor(p, joinedAlone) {
      var st = stateOf(p), r = roleOf(p), email = (p.contactemail || '').trim(), phone = (p.contactphone || '').trim();
      var shared = sharedNow.has(p.displayID), sent = sentNow.has(p.displayID);
      var row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = '<div class="av"></div><button type="button" class="who2" title="Edit"><div class="nm"><span></span></div><span class="st"></span></button>';
      row.querySelector('.who2').onclick = () => { close(); _dotconfOpenEditParticipant(orchestrator, p); };
      row.querySelector('.who2').setAttribute('aria-label', 'Edit ' + (p.name || 'this person'));
      var av = row.querySelector('.av');
      av.textContent = (p.name || '?').split(/\s+/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase();
      av.style.background = colourOf(p);
      row.querySelector('.nm span').textContent = p.name || 'Unnamed';
      if (r !== 'guest') {
        var chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = r === 'producer' ? 'PRODUCER' : 'HOST';
        chip.style.cssText = r === 'producer' ? 'color:#5f3dc4;background:#f3f0ff;' : 'color:#1864ab;background:#e7f5ff;';
        row.querySelector('.nm').appendChild(chip);
      }
      var stEl = row.querySelector('.st');
      stEl.textContent = st === 'incall' ? 'In the show now' : shared ? 'Link shared'
        : joinedAlone ? (p.title ? p.title : 'Joined on their own')
        : st === 'invited' ? (p.presenceState === 'left' ? 'Was in the show' : p.presenceState === 'viewed' ? 'Opened the link' : 'Invited')
        : (email || phone) ? 'Not invited yet' : 'No email or mobile';
      stEl.style.color = st === 'incall' ? '#2b8a3e' : (!joinedAlone && st === 'new' && !shared && (email || phone)) ? '#c2410c' : '#5c636a';

      if (joinedAlone) {
        var kb = document.createElement('button');
        kb.type = 'button'; kb.className = 'btn'; kb.textContent = 'Keep';
        kb.title = 'Move to your list — they stay when you clear people who joined on their own';
        kb.onclick = () => keepOne(p, kb);
        row.appendChild(kb);
      } else {
        if (st !== 'incall' && (email || phone)) {
          var byText = !email;
          var again = st === 'invited' || shared;
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'btn' + ((sent || (byText && shared)) ? ' sent' : again ? '' : ' primary');
          b.textContent = sent ? 'Sent ✓' : (byText && shared) ? 'Opened ✓' : again ? (byText ? 'Text again' : 'Resend') : (byText ? (onPhone ? 'Text' : 'Text invite') : (onPhone ? 'Email' : 'Email invite'));
          b.onclick = () => byText ? sendText(p) : sendEmail(p, b);
          row.appendChild(b);
        }
        var sb = document.createElement('button');
        sb.type = 'button';
        sb.className = 'btn icon';
        sb.innerHTML = _dcpIcon(canShare ? 'share' : 'copy', 16);
        sb.setAttribute('aria-label', (canShare ? 'Share ' : 'Copy ') + (p.name || 'their') + '’s link');
        sb.title = canShare ? 'Share their link' : 'Copy their link';
        sb.onclick = () => shareOne(p, sb);
        row.appendChild(sb);
      }

      // Remove: two taps. Not while they're in the show.
      var armed = armedRemove === p.displayID;
      var tb = document.createElement('button');
      tb.type = 'button';
      tb.className = 'btn ' + (armed ? 'danger' : 'icon trash');
      if (armed) tb.textContent = 'Remove';
      else tb.innerHTML = _dcpIcon('trash', 16);
      var crewNote = r !== 'guest' ? ' Their private link will stop working.' : '';
      tb.setAttribute('aria-label', armed ? 'Confirm: remove ' + (p.name || 'them') + '.' + crewNote : 'Remove ' + (p.name || 'them'));
      tb.title = st === 'incall' ? 'In the show — remove after they leave' : armed ? 'Click again to remove.' + crewNote : 'Remove';
      if (st === 'incall') tb.disabled = true;
      tb.onclick = async e => {
        e.stopPropagation();
        if (!armed) { armedRemove = p.displayID; paintList(); overlay.querySelector('.btn.danger')?.focus(); return; }
        tb.disabled = true; tb.textContent = 'Removing…';
        try { await removeOne(p); notify((p.name || 'They') + ' removed.'); }
        catch (ex) { console.error('[dotconf] remove failed:', ex); _showError('Could not remove ' + (p.name || 'them') + '.'); }
        armedRemove = null; paintMode(); paintList();
      };
      row.appendChild(tb);
      return row;
    }

    function paintList() {
      var rows = $('.rows');
      rows.innerHTML = '';
      var all = everyone();
      var roster = all.filter(p => !p.selfAdded), alone = all.filter(p => p.selfAdded);
      var ppl = roster.slice().sort((a, b) => (roleOf(a) === 'guest') - (roleOf(b) === 'guest') || order[stateOf(a)] - order[stateOf(b)]);
      if (!ppl.length) {
        var e = document.createElement('div');
        e.className = 'empty';
        e.textContent = _dotconfAccessOf(conf) === 'open' ? 'Nobody added yet — share the link, or add someone above.' : 'Nobody on the list yet — add someone above.';
        rows.appendChild(e);
      }
      ppl.forEach(p => rows.appendChild(rowFor(p, false)));

      if (alone.length) {
        var live = alone.filter(p => stateOf(p) === 'incall'), removable = alone.filter(p => stateOf(p) !== 'incall');
        var g = document.createElement('div');
        g.className = 'grp';
        g.innerHTML = '<button type="button" class="grp-t" aria-expanded="false">' + _dcpIcon('down', 14) + '<span></span></button><span style="flex:1"></span>';
        g.querySelector('span').textContent = 'Joined on their own · ' + alone.length;
        var tgl = g.querySelector('.grp-t');
        tgl.setAttribute('aria-expanded', selfOpen ? 'true' : 'false');
        tgl.onclick = () => { selfOpen = !selfOpen; paintList(); };
        if (removable.length && !armedAll) {
          var ra = document.createElement('button');
          ra.type = 'button'; ra.className = 'grp-rm'; ra.textContent = 'Remove all';
          ra.onclick = e => { e.stopPropagation(); armedAll = true; paintList(); overlay.querySelector('.grp-confirm .btn.danger')?.focus(); };
          g.appendChild(ra);
        }
        rows.appendChild(g);
        if (removable.length && armedAll) {
          // Confirm in place: what goes, what stays.
          var cf = document.createElement('div');
          cf.className = 'grp-confirm';
          cf.setAttribute('role', 'alert');
          var msg = 'Remove ' + removable.length + (removable.length === 1 ? ' person' : ' people') + ' who joined on their own?' +
            (_dotconfAccessOf(conf) === 'open' ? ' They can join again with the link.' : '') +
            (live.length ? ' ' + live.length + (live.length === 1 ? ' person in the show now stays.' : ' people in the show now stay.') : '');
          cf.innerHTML = '<span></span><span style="display:flex;gap:8px;"><button type="button" class="btn danger">Remove ' + removable.length + '</button><button type="button" class="btn no">Cancel</button></span>';
          cf.querySelector('span').textContent = msg;
          cf.querySelector('.no').onclick = e => { e.stopPropagation(); armedAll = false; paintList(); };
          var yes = cf.querySelector('.danger');
          yes.onclick = async e => {
            e.stopPropagation();
            yes.disabled = true; yes.textContent = 'Removing…';
            var ok = 0, failed = 0;
            for (var p of removable) { try { await removeOne(p); ok++; } catch (ex) { failed++; console.error('[dotconf] remove failed:', ex); } }
            notify(ok + ' removed' + (failed ? ' — ' + failed + ' failed' : '') + '.');
            armedAll = false; paintMode(); paintList();
          };
          rows.appendChild(cf);
        }
        if (selfOpen) alone.slice().sort((a, b) => order[stateOf(a)] - order[stateOf(b)]).forEach(p => rows.appendChild(rowFor(p, true)));
      }
      var waiting = everyone().filter(p => stateOf(p) === 'new' && (p.contactemail || '').trim() && !sharedNow.has(p.displayID));
      var all = $('.all');
      all.disabled = !waiting.length;
      all.textContent = waiting.length ? 'Invite ' + waiting.length + ' by email' : 'All emails sent';
      all.onclick = async () => {
        all.disabled = true; all.textContent = 'Sending…';
        var ok = 0, failed = 0;
        for (var p of waiting) {
          try { await _dotconfEmailInvite(orchestrator, p, p.contactemail, await _dotconfEnsureLink(orchestrator, p)); await markInvited(p); linkCrew(p); sentNow.add(p.displayID); ok++; }
          catch (e) { failed++; if (e && e.message === 'no-crew-key') _dotconfCrewLinkError(e); else console.error('[dotconf] invite email failed for', p.name, e); }
        }
        notify('✅ ' + ok + ' emailed' + (failed ? ' — ' + failed + ' failed' : ''));
        paintList();
      };
      if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
    }

    paintMode(); paintAdd(); paintList();
    document.body.appendChild(overlay);
    if (opts.focusAdd) { $('.add').classList.add('focus'); nameIn.focus(); }
    else $('.x').focus();
  }

  function _dotconfSetJoining(orchestrator, on) {
    orchestrator._dotconfJoining = on;
    document.querySelectorAll('[data-dotconf-join]').forEach(b => {
      b.disabled = on;
      b.style.opacity = on ? '0.5' : '';
      b.style.cursor  = on ? 'default' : 'pointer';
    });
  }
  
  async function _cfApi(methodAndPath, body) {
    var spaceIdx = methodAndPath.indexOf(' ');
    var method   = methodAndPath.slice(0, spaceIdx);
    var path     = methodAndPath.slice(spaceIdx + 1);
    var url      = '/newauth/api/conf' + path;
   
    var headers = { 'Content-Type': 'application/json' };
    // Host / producer link for this show ("participantDisplayID.key") — requests start with /<show ID>/
    var crew = _crewAuthFor(path.split('?')[0].split('/')[1]);
    if (crew) headers['X-DotConf-Crew'] = crew;
    var res = await fetch(url, {
      method: method,
      headers: headers,
      body: (method === 'GET') ? undefined : JSON.stringify(body || {})
    });
   
    if (!res.ok) {
      var errText = '';
      try { errText = await res.text(); } catch (ignore) {}
      throw new Error('[dotconf] _cfApi ' + method + ' ' + path + ' failed: ' + res.status + ' ' + errText);
    }
    return res.json();
  }
   
  // Cloudflare returns not_found_track_error if we pull a track a moment before its
  // publisher's packets arrive (right after they go live). Retry briefly; a failed
  // pull returns no SDP, so it leaves our session's signaling state untouched.
  async function _pullWithRetry(confDisplayID, tenantId, body) {
    var delays = [0, 1000, 2000, 4000, 6000];
    for (var i = 0; i < delays.length; i++) {
      if (delays[i]) await new Promise(r => setTimeout(r, delays[i]));
      try {
        return await _cfApi('POST /' + confDisplayID + '/tracks/pull?tenantId=' + tenantId, body);
      } catch (e) {
        var retryable = /not_found_track_error|empty_track_error/.test(String(e && e.message));
        if (!retryable || i === delays.length - 1) throw e;
        console.log('[dotconf] track not ready yet, retrying pull in', delays[i + 1], 'ms');
      }
    }
  }
  
  async function getIceServers() {
    const resp = await fetch('/newauth/api/getIceServers', {
      method: 'POST',
      credentials: 'include', // sends the flake cookie automatically
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}) // or { flake: '...' } for the non-cookie fallback path
    });

    if (!resp.ok) {
      console.warn('[dotconf] getIceServers request failed, falling back to STUN-only');
      return [{ urls: ['stun:stun.cloudflare.com:3478'] }];
    }

    var data = await resp.json();

    if (!data.turnEnabled) {
      console.warn('[dotconf] TURN unavailable for this session — STUN-only, may fail on restrictive networks');
    }

    return data.iceServers; // pass straight through, whatever shape it's in
  }
  
  function _waitForIceGatheringComplete(pc) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(resolve => {
      function check() {
        if (pc.iceGatheringState === 'complete') {
          pc.removeEventListener('icegatheringstatechange', check);
          resolve();
        }
      }
      pc.addEventListener('icegatheringstatechange', check);
      // Safety timeout — don't hang forever if gathering stalls
      setTimeout(resolve, 8000);
    });
  }
  
  var PREVIEW_REFRESH_MS = 25000; // refresh prepared connection if preview stays open this long
  var _previewRefreshTimer = null;
  
  async function _startDotConfPreview(orchestrator) {
        if (orchestrator._dotconfCallLive || document.getElementById('dotconf-preview-widget')) return;
        if (orchestrator._dotconfJoining || orchestrator._dotconfCallLive) return;
        _dotconfSetJoining(orchestrator, true);
        
        var conf = _getCurrentDotConf(orchestrator);
        if (!conf) return;

        var n = (conf.participants || []).filter(
          p => !p.isHost &&
               ['joining', 'live', 'audio_only', 'listening'].includes(p.presenceState)
        ).length;

        if (n >= HARD_CAP) {
          _showError("This conference is full (max " + HARD_CAP + " participants).");
          return;
        }

        var tenantId = _getTenantId(orchestrator);
        var myId     = _getMyDotConfParticipantDisplayID(orchestrator);
        if (!myId) {
          console.error("[dotconf] _startDotConfPreview — no identified participant, aborting");
          return;
        }
        _cachedMyId = myId;

        // Unlock the AudioContext HERE, synchronously, while we're still inside
        // the original click's user-activation window. Doing this after the
        // getUserMedia await (and its permission prompt) is too late — browsers
        // will silently leave the context suspended, and the preview audio
        // meter never animates even though the mic itself works fine.
        if (!_audioCtx || _audioCtx.state === 'closed') {
          _audioCtx = new AudioContext();
        }
        if (_audioCtx.state === 'suspended') {
          _audioCtx.resume().catch(function(e) {
            console.warn('[dotconf] AudioContext resume failed at preview start:', e);
          });
        }

        try {
          // Spelled out (these are the browser defaults, except voiceIsolation — a
          // stronger, ML-based clean-up on some systems; ignored where unsupported).
          var producer = _dotconfIsProducerPid(orchestrator, myId);
          _localStream = await navigator.mediaDevices.getUserMedia({
            video: !producer,   // a producer joins with the mic only — the browser never asks for the camera
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, voiceIsolation: true }
          });
          if (producer) {
            _localStream.addTrack(_dotconfBlackVideoTrack());   // publishing expects a video track
            _localStream._dotconfMicOnly = true;               // the preview shows a mic panel, not the black track
            _cameraOff = true;
          }

          var myName = (conf.participants.find(p => p.displayID === myId) || {}).name || 'You';

          _renderDotConfPreview(orchestrator, _localStream, myName, () => {
            _finishDotConfConnect(orchestrator, conf, tenantId, myId, n);
          });

          _prepareDotConfConnection(orchestrator, tenantId, conf.displayID);

            _previewRefreshTimer = setInterval(() => {
              console.log('[dotconf] preview dwell exceeded threshold — refreshing prepared connection');
              _teardownPreparedConnection();
              _prepareDotConfConnection(orchestrator, tenantId, conf.displayID);
            }, PREVIEW_REFRESH_MS);

        } catch (e) {
          console.error('[dotconf] _startDotConfPreview failed:', e);
          _showError('Could not access camera/microphone. Please check permissions and try again.');
          _stopAllMedia();
        }
    }
  
  function _teardownPreparedConnection() {
    if (_peerConnection) {
      try { _peerConnection.close(); } catch (e) {}
      _peerConnection = null;
    }
    _preparedOfferSdp = null;
    _prepareInProgress = null;
  }

  function _stopPreviewRefreshTimer() {
    if (_previewRefreshTimer) {
      clearInterval(_previewRefreshTimer);
      _previewRefreshTimer = null;
    }
  }
  
  // Invite links must never carry the real tenant UUID — it's the server's proof of
  // host identity. Build the URL from display IDs only, whatever the host's own path uses.
  function _dotconfGuestUrl(orchestrator) {
    var guestPath = (orchestrator.currentPath || []).map(seg => Object.assign({}, seg, { asuuid: false }));
    return orchestrator.getAppUrl(guestPath);
  }

  var _preparedOfferSdp = null;
  var _prepareInProgress = null; // the in-flight promise, so the click handler can await it if not yet done

  function _prepareDotConfConnection(orchestrator, tenantId, confDisplayID) {
    _prepareInProgress = (async () => {
      var iceServers = await getIceServers();
      // (A second line here used to replace this with a STUN-only connection, so the
      // TURN relays from getIceServers() were never used — people behind strict
      // firewalls couldn't connect.)
      _peerConnection = new RTCPeerConnection({ iceServers: iceServers });
      _attachPeerConnectionHandlers(orchestrator, tenantId, confDisplayID);

      _localStream.getTracks().forEach(track => _peerConnection.addTrack(track, _localStream));

      var offer = await _peerConnection.createOffer();
      await _peerConnection.setLocalDescription(offer);
      await _waitForIceGatheringComplete(_peerConnection);
      _preparedOfferSdp = _peerConnection.localDescription.sdp;
    })();
    return _prepareInProgress;
  }

  async function _finishDotConfConnect(orchestrator, conf, tenantId, myId, participantCountAtPreviewTime) {
        _initialNegotiationDone = false;

        if (participantCountAtPreviewTime >= WARN_AT && !_largeMeetingWarned) {
          _largeMeetingWarned = true;
          _showNotice("Large call — video will be limited to active speakers.");
        }

        var myAudioTrack = _localStream.getAudioTracks()[0];
        if (myAudioTrack) {
          _attachAudioAnalyser(myAudioTrack.id, myAudioTrack);
        }

        try {
          // Prep may still be running if the user clicked unusually fast —
          // wait for it rather than assume it's done.
          if (_prepareInProgress) await _prepareInProgress;
          if (!_preparedOfferSdp || !_peerConnection) {
            throw new Error('connection was not prepared successfully');
          }

          // Ensure SSE is live for this join — it may have been closed by a
          // prior leave and never reopened (only the platform's initial
          // page-load hook calls dotconfOpenSSE otherwise). Without an active
          // SSE connection, local presenceState never updates on
          // participant.live, and the center tile never appears even though
          // the peer connection itself succeeds. _openSSE safely replaces any
          // existing connection, so calling this unconditionally is fine.
          orchestrator.dotconfOpenSSE(orchestrator, tenantId, conf.displayID, myId);

          // 1. Create session on server
          var sessionResp = await _cfApi(
            'POST /' + conf.displayID + '/session/new?tenantId=' + tenantId,
            { participantDisplayID: myId }
          );
          _mySessionId = sessionResp.sessionId;

          // 2. Publish tracks — using the offer prepared during preview
          var publishResp = await _cfApi(
            'POST /' + conf.displayID + '/tracks/publish?tenantId=' + tenantId,
            { sessionId: _mySessionId, offerSdp: _preparedOfferSdp }
          );

          // 3. Set remote description
          await _peerConnection.setRemoteDescription({ type: 'answer', sdp: publishResp.answerSdp });
          _initialNegotiationDone = true;

          _myLocalTracks = [
            { trackName: publishResp.audioTrackId, mid: '0', kind: 'audio' },
            { trackName: publishResp.videoTrackId, mid: '1', kind: 'video' }
          ];

          _roster[myId] = Object.assign({}, _roster[myId], {
            audioTrackId: publishResp.audioTrackId,
            videoTrackId: publishResp.videoTrackId,
            cfSessionId:  _mySessionId
          });

          await _subscribeAudioForRoster(orchestrator, tenantId, conf.displayID, _mySessionId);

          _startCheapAudioLevelPolling();
          _startAudioLevelUpdates();

          orchestrator.dotconfStartLayout(orchestrator);

          orchestrator._dotconfCallLive = true;
          _dotconfSetJoining(orchestrator, false);
          _dotconfMarkInCall(conf, true);            // survives a reload of this tab → "Rejoin" prompt
          _dotconfClearAllPreviews();               // you're in — real video takes over
          Object.keys(_previewSnaps).forEach(pid => _dotconfDropSnapshot(pid));
          _previewFetchedAt = {};
          _dotconfStartSnapshotUploads(orchestrator);
          _dotconfSyncAddButton(orchestrator);
          _dotconfResumeShare(orchestrator); // someone was already sharing when we joined
          if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();

      } catch (e) {
        console.error('[dotconf] _finishDotConfConnect failed:', e);
        _showError('Could not join the call. Please check your connection and try again.');

        // Put the user back where they started: no dead preview, button usable again.
        _stopPreviewAudioMeter();
        _stopPreviewRefreshTimer();
        document.getElementById('dotconf-preview-widget')?.remove();
        _teardownPreparedConnection();
        _stopAllMedia();

        _mySessionId      = null;
        _myLocalTracks    = null;
        _preparedOfferSdp = null;
        orchestrator._dotconfCallLive = false;
        _dotconfSetJoining(orchestrator, false);
        if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
      }
    }


   
   
  // ── A3. _leaveDotConf — REPLACE your existing stub. ──
   
  async function _leaveDotConf(orchestrator) {
      var conf     = _getCurrentDotConf(orchestrator);
      var tenantId = conf ? _getTenantId(orchestrator) : null;

      try {
        if (_mySessionId && conf) {
          await _cfApi(
            'PUT /' + conf.displayID + '/tracks/close?tenantId=' + tenantId,
            { sessionId: _mySessionId, tracks: _myLocalTracks || [], speakingSec: Math.round(_mySpeakingSec) }
          );
        }
      } catch (e) {
        console.error('[dotconf] _leaveDotConf close call failed:', e);
      }

      // Release camera/mic first and unconditionally — the most user-visible,
      // privacy-sensitive step must not be skippable by a failure anywhere
      // else in this teardown sequence.
      try {
        _stopAllMedia();
      } catch (e) {
        console.error('[dotconf] _stopAllMedia failed during leave:', e);
      }

      try {
        var hostDisplayID = _getHostDisplayID(orchestrator);
        var hostDot = hostDisplayID ? _getDotElement(hostDisplayID) : null;
        if (hostDot) { hostDot.remove(); _dotElCache.delete(hostDisplayID); }
        _removeCallControls();
        orchestrator.dotconfStopLayout(orchestrator);
        _stopCheapAudioLevelPolling();
        _stopAudioLevelUpdates();
        _closeSSE();
        // Drop every video tile (they'd otherwise freeze on their last frame) and
        // rebuild the canvas as plain presence dots.
        document.querySelectorAll('#canvas-area .dot').forEach(d => {
          if (d.dataset.morphed === 'true' || d.dataset.tier === 'feedDot') _removeTileVideo(d);
        });
        _dotconfStopSnapshotUploads();            // the server clears your snapshot in markLeft
        _showTeardown();
        _dotconfAudioTeardown();
        _midToTrackName = {};
      } catch (e) {
        console.error('[dotconf] _leaveDotConf teardown failed partway:', e);
      }

      orchestrator._dotconfCallLive   = false;
      _dotconfSetJoining(orchestrator, false);
      _dotconfMarkInCall(conf, false);              // left on purpose — no rejoin prompt
      _dotconfSyncAddButton(orchestrator);
      if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
      if (typeof orchestrator.render === 'function') orchestrator.render();
      _mySessionId                    = null;
      _myLocalTracks                  = null;
      _mySpeakingSec                  = 0;
      _videoSubscribedTier            = new Set();
      _initialNegotiationDone         = false;

      // Keep watching briefly after leaving, so this page doesn't freeze on the moment
      // you left (e.g. the host still shown as live after they end the call). Stops
      // after 30 s, or as soon as the call ends. Only if we're still on this conference.
      try {
        var stillHere = conf && _getCurrentDotConf(orchestrator);
        if (stillHere && stillHere.displayID === conf.displayID && !_sseSource) {
          _openSSE(orchestrator, tenantId, conf.displayID, _getMyDotConfParticipantDisplayID(orchestrator) || null);
          _afterLeaveTimer = setTimeout(() => {
            _afterLeaveTimer = null;
            if (!orchestrator._dotconfCallLive) _closeSSE();
          }, 30000);
        }
      } catch (e) {
        console.warn('[dotconf] could not keep watching after leaving:', e);
      }
  }
   
   
  // ── A4. _attachPeerConnectionHandlers — new. ──
  // ontrack no longer unconditionally attaches the fine-grained AnalyserNode
  // to every audio track — that only happens once a participant enters a
  // video tier (see _subscribeVideoForParticipant). Everyone else's level
  // comes from the cheap getStats() poll.
   
  function _attachPeerConnectionHandlers(orchestrator, tenantId, confDisplayID) {
   
    _peerConnection.ontrack = (event) => {
      if (_screenPullExpect) { _screenPullExpect.captured.push(event); return; } // screen share — handled by _pullScreen
      var track = event.track;
      var mid   = event.transceiver ? event.transceiver.mid : null;

      // Cloudflare replaces track/stream IDs with its own, so track.id never equals our
      // trackName. Match by mid instead, using the trackName → mid list from the pull.
      var trackName = mid != null ? _midToTrackName[String(mid)] : null;

      var ownerId = null;
      if (trackName) {
        for (var pid in _roster) {
          var r = _roster[pid];
          if (r && (r.audioTrackId === trackName || r.videoTrackId === trackName)) { ownerId = pid; break; }
        }
      }
      if (!ownerId) console.warn('[dotconf] ontrack: no owner for mid', mid, 'trackName', trackName);

      var entry = Object.assign({}, (trackName && _tracks[trackName]) || _tracks[track.id], {
        kind: track.kind,
        participantDisplayID: ownerId,
        mediaStreamTrack: track,
        mid: mid,
        trackName: trackName
      });
      // Same entry under both keys: tile code looks up by Cloudflare trackName,
      // stats/analyser code by the browser's track id.
      _tracks[track.id] = entry;
      if (trackName) _tracks[trackName] = entry;

      // Record which mid a participant's video landed on — needed to close
      // exactly that track when the tier system demotes them.
      if (track.kind === 'video' && ownerId && _roster[ownerId]) {
        _roster[ownerId]._videoMid = mid;
      }
      
      // The tile may have been created before this track arrived, and the morph
      // functions only attach video when they run — attach now so it doesn't stay blank.
      if (track.kind === 'video' && ownerId && trackName) {
        var tileEl = _getDotElement(ownerId);
        if (tileEl && (tileEl.dataset.morphed === 'true' || tileEl.dataset.tier === 'feedDot')) {
          _attachVideoToTile(tileEl, ownerId, trackName, orchestrator);
        }
      }

      // Play remote voices (one <audio> per person, switched by show-mode rules).
      if (track.kind === 'audio' && ownerId) {
        _dotconfAttachAudio(ownerId, track);
      }

      if (ownerId && typeof _attachTrackEvents === 'function') {
        _attachTrackEvents(ownerId, track);
      }
    };
    
    _peerConnection.onicecandidate = (event) => {
      if (event.candidate) {
        console.log('[dotconf] candidate:', event.candidate.type, event.candidate.address || event.candidate.candidate);
      } else {
        console.log('[dotconf] candidate gathering finished (null candidate)');
      }
    };
    
    // These fire for every network adapter / port that can't reach a STUN or TURN
    // server (701 = no reply), even when another route connects fine. Not an error
    // on their own — the connectionState log below says whether the call failed.
    _peerConnection.onicecandidateerror = (event) => {
      console.debug('[dotconf] ICE candidate error (usually harmless):', event.errorCode, event.errorText, event.url);
    };
   
    _peerConnection.onconnectionstatechange = () => {
      var state = _peerConnection.connectionState;
      console.log('[dotconf] connectionState:', state);
   
      if (state === 'connected') {
        console.log('[diag] live call with sessionId:', _mySessionId);
        var hasVideo = _localStream ? _localStream.getVideoTracks().length > 0 : false;
        var hasAudio = _localStream ? _localStream.getAudioTracks().length > 0 : false;
        _cfApi(
          'POST /' + confDisplayID + '/participant/live?tenantId=' + tenantId,
          { sessionId: _mySessionId, hasVideo: hasVideo, hasAudio: hasAudio }
        ).catch(e => console.error('[dotconf] participant/live failed:', e));

        _renderCallControls(orchestrator);
        
        document.getElementById('dotconf-preview-widget')?.remove();
        
        // Host's own tile is now eligible to render as the center rect (see
        // _tickLayout's isHost&&isLive branch) — the corner self-view widget
        // is redundant from this point on. Non-host participants keep theirs,
        // since they have no other on-canvas view of themselves.
        var myId = _getMyDotConfParticipantDisplayID(orchestrator);
        if (myId && myId === _getHostDisplayID(orchestrator) &&
            typeof orchestrator.dotconfRemoveSelfView === 'function') {
          orchestrator.dotconfRemoveSelfView();
        }
      }
   
      if (state === 'disconnected') {
        setTimeout(() => {
          if (_peerConnection && _peerConnection.connectionState === 'disconnected') {
            console.warn('[dotconf] still disconnected after 5s — attempting ICE restart');
            _peerConnection.restartIce();
          }
        }, 5000);
      }
   
      if (state === 'failed') {
        console.error('[dotconf] connection failed — leaving call');
        _leaveDotConf(orchestrator);
      }
    };
   
    // Safety net only — pulling remote tracks does NOT go through this
    // (see A5/A6: explicit pull → answer → renegotiate). Only fires if
    // something adds a local track/transceiver after the initial publish,
    // which Phase 2 doesn't do.


    _peerConnection.onnegotiationneeded = async () => {
      if (!_initialNegotiationDone) {
        console.log('[dotconf] onnegotiationneeded — skipping, initial publish in progress');
        return;
      }
      try {
        var offer = await _peerConnection.createOffer();
        await _peerConnection.setLocalDescription(offer);
        await _cfApi(
          'PUT /' + confDisplayID + '/tracks/renegotiate?tenantId=' + tenantId,
          { sessionId: _mySessionId, answerSdp: offer.sdp }
        );
      } catch (e) {
        console.error('[dotconf] onnegotiationneeded failed:', e);
      }
    };
  }
   
   
  // ── A5. Audio subscription — new. Broad, for everyone. ──
  // Feeds tier-eligibility detection for the whole roster.
   
  async function _subscribeAudioForRoster(orchestrator, tenantId, confDisplayID, sessionId) {
    var myId = _getMyDotConfParticipantDisplayID(orchestrator);
    var conf = _getCurrentDotConf(orchestrator);
    var activeIds = new Set((conf?.participants || [])
      .filter(p => ['joining', 'live', 'audio_only', 'listening'].includes(p.presenceState))
      .map(p => p.displayID));

    var ids = Object.keys(_roster).filter(pid => {
      var r = _roster[pid];
      return pid !== myId && activeIds.has(pid) && r && r.audioTrackId && r.cfSessionId;
    });

    // One pull per participant, each going through the shared _negotiationQueue
    // inside _subscribeAudioForParticipant, so this can never interleave with a
    // video, audio or screen negotiation on the same session.
    for (var pid of ids) {
      await _subscribeAudioForParticipant(orchestrator, tenantId, confDisplayID, sessionId, pid);
    }
  }
   
  async function _subscribeAudioForParticipant(orchestrator, tenantId, confDisplayID, sessionId, participantDisplayID) {
      var r = _roster[participantDisplayID];
      if (!r || !r.audioTrackId || !r.cfSessionId) {
        console.warn('[dotconf] cannot subscribe audio for', participantDisplayID, '— missing cfSessionId in roster');
        return;
      }
      if (r._audioSubscribed || r._audioSubscribing) return;
      r._audioSubscribing = true;

      _negotiationQueue = _negotiationQueue.then(async function() {
        try {
          var track = { trackName: r.audioTrackId, sessionId: r.cfSessionId };

          var pullResp = await _pullWithRetry(confDisplayID, tenantId,
            { sessionId: sessionId, tracks: [track] }
          );
          _recordPulledMids(pullResp);
          await _peerConnection.setRemoteDescription({ type: 'offer', sdp: pullResp.offerSdp });
          var answer = await _peerConnection.createAnswer();
          await _peerConnection.setLocalDescription(answer);
          await _cfApi(
            'PUT /' + confDisplayID + '/tracks/renegotiate?tenantId=' + tenantId,
            { sessionId: sessionId, answerSdp: answer.sdp }
          );

          _roster[participantDisplayID]._audioSubscribed = true;
        } catch (e) {
          console.error('[dotconf] _subscribeAudioForParticipant failed for', participantDisplayID, e);
        } finally {
          if (_roster[participantDisplayID]) _roster[participantDisplayID]._audioSubscribing = false;
        }
      }, function(e) {
        console.error('[dotconf] _subscribeAudioForParticipant queue error for', participantDisplayID, e);
        if (_roster[participantDisplayID]) _roster[participantDisplayID]._audioSubscribing = false;
      });

      return _negotiationQueue;
    }
   
   
  // ── A6. Video subscription — new. Tier-gated, called only from _tickLayout. ──
  // Pairs with attaching/detaching the fine-grained AnalyserNode: only
  // visible (rect/feed-dot) participants get the finer real-time level data
  // used for the visual size-pulse.
   
  var _negotiationQueue = Promise.resolve(); // module-level, shared across all participants

  async function _subscribeVideoForParticipant(orchestrator, tenantId, confDisplayID, participantDisplayID, tier) {
      var r = _roster[participantDisplayID];
      if (!r || !r.videoTrackId || !r.cfSessionId) return;
      if (r._videoSubscribed || r._videoSubscribing) return;
      r._videoSubscribing = true;

      // Cloudflare's Realtime API requires one offer/answer cycle on a session
      // to fully resolve before the next starts. Multiple fake participants
      // going live close together previously fired overlapping pull+renegotiate
      // calls against the same shared _peerConnection/_mySessionId, corrupting
      // its signaling state ("API requests were possibly made out-of-order" —
      // Cloudflare's own error). Chain all negotiations through one queue so
      // they run strictly one at a time, regardless of which participant.
      var runNegotiation = async function() {
        var preferredRid = (tier === 'rect') ? null : 'q';
        var track = { trackName: r.videoTrackId, sessionId: r.cfSessionId };
        if (preferredRid) track.simulcast = { preferredRid: preferredRid };

        var pullResp = await _pullWithRetry(confDisplayID, tenantId, { sessionId: _mySessionId, tracks: [track] });
        _recordPulledMids(pullResp);
        await _peerConnection.setRemoteDescription({ type: 'offer', sdp: pullResp.offerSdp });
        var answer = await _peerConnection.createAnswer();
        await _peerConnection.setLocalDescription(answer);
        await _cfApi(
          'PUT /' + confDisplayID + '/tracks/renegotiate?tenantId=' + tenantId,
          { sessionId: _mySessionId, answerSdp: answer.sdp }
        );

        _roster[participantDisplayID]._videoSubscribed = true;

        var audioEntry = _tracks[r.audioTrackId];
        if (audioEntry && audioEntry.mediaStreamTrack && !audioEntry.analyser) {
          _attachAudioAnalyser(r.audioTrackId, audioEntry.mediaStreamTrack);
        }
      };

      // Chain with BOTH handlers so one failed negotiation doesn't permanently
      // wedge the queue for every participant after it.
      _negotiationQueue = _negotiationQueue.then(runNegotiation, runNegotiation);

      try {
        await _negotiationQueue;
      } catch (e) {
        console.error('[dotconf] _subscribeVideoForParticipant failed for', participantDisplayID, e);
      } finally {
        if (_roster[participantDisplayID]) _roster[participantDisplayID]._videoSubscribing = false;
      }
  }
   
  async function _unsubscribeVideoForParticipant(orchestrator, tenantId, confDisplayID, participantDisplayID) {
      var r = _roster[participantDisplayID];
      if (!r || !r._videoSubscribed) return;

      var mid = r._videoMid;
      if (!mid) {
        console.warn('[dotconf] cannot unsubscribe video for', participantDisplayID, '— mid unknown yet');
        return;
      }

      // Same shared queue as _subscribeVideoForParticipant — see the comment
      // there. Closing tracks still mutates this session on Cloudflare's
      // side, so it needs to serialize against any in-flight pull/renegotiate
      // too, not just against other unsubscribes.
      var runClose = async function() {
        await _cfApi(
          'PUT /' + confDisplayID + '/tracks/close?tenantId=' + tenantId,
          { sessionId: _mySessionId, tracks: [{ trackName: r.videoTrackId, mid: mid }] }
        );
        _roster[participantDisplayID]._videoSubscribed = false;
        _roster[participantDisplayID]._videoMid = null;

        if (r.audioTrackId && _tracks[r.audioTrackId]) {
          delete _tracks[r.audioTrackId].analyser;
        }
      };

      _negotiationQueue = _negotiationQueue.then(runClose, runClose);

      try {
        await _negotiationQueue;
      } catch (e) {
        console.error('[dotconf] _unsubscribeVideoForParticipant failed for', participantDisplayID, e);
      }
  }
   
   
  // ── A7. Cheap audio level polling — new. Runs for ALL audio tracks that ──
  // don't already have a fine-grained analyser attached.
   
  function _startCheapAudioLevelPolling() {
    if (_cheapLevelInterval) return;

    // getStats() levels for every audio track — remote (inbound-rtp) and my own
    // mic (media-source). Stored as statsLevel, next to the analyser's audioLevel;
    // _getAudioLevel uses whichever is higher.
    _cheapLevelInterval = setInterval(async () => {
      if (!_peerConnection) return;
      try {
        var stats = await _peerConnection.getStats();
        var myAudioTrack = _localStream ? _localStream.getAudioTracks()[0] : null;
        stats.forEach(report => {
          if (report.kind !== 'audio' || typeof report.audioLevel !== 'number') return;
          var key = null;
          if (report.type === 'inbound-rtp') key = report.trackIdentifier || report.trackId;
          else if (report.type === 'media-source' && myAudioTrack) key = myAudioTrack.id;
          if (!key) return;
          var t = _tracks[key] || (_tracks[key] = {});
          // No extra smoothing: Chrome's audioLevel is already smoothed, and a second
          // layer stretches the tail of sharp sounds (snaps, knocks) into "speech".
          t.statsLevel = report.audioLevel;
          if (t.trackName && _tracks[t.trackName] && _tracks[t.trackName] !== t) {
            _tracks[t.trackName].statsLevel = t.statsLevel; // copy under the Cloudflare name too
          }
        });

        // Accumulate our own speaking time locally (written once on leave)
        if (_cachedMyId && _isSpeechLevel(_cachedMyId, _getAudioLevel(_cachedMyId), !!_speakingStarted[_cachedMyId])) {
          _mySpeakingSec += 0.25; // this loop runs every 250ms
        }
      } catch (e) {
        console.error('[dotconf] cheap audio level poll failed:', e);
      }
    }, 250);
  }

  function _stopCheapAudioLevelPolling() {
    if (_cheapLevelInterval) {
      clearInterval(_cheapLevelInterval);
      _cheapLevelInterval = null;
    }
  }
   
   
  // ── A8. Elastic tier sizing — new. ──
   
  function _maxRectsFor(n) {
    if (n <= 6)   return 4;   // current default — includes host
    if (n <= 20)  return 3;
    if (n <= 50)  return 2;
    return 1;                 // host only, above 50
  }
   
  function _maxFeedDotsFor(n) {
    if (n <= 6)   return 2;   // current default
    if (n <= 20)  return 2;
    if (n <= 50)  return 1;
    return 0;                 // above 50, only rects (+ pinned) get video
  }
   
   
  // ── A9. dotconfStartLayout / dotconfStopLayout — new (confirmed absent). ──
   
  function dotconfStartLayout(orchestrator) {
    if (_layoutInterval) return;
    _bubbleStart(orchestrator);
    _layoutInterval = setInterval(() => _tickLayout(orchestrator), 200);
  }
   
  function dotconfStopLayout() {
    if (_layoutInterval) {
      clearInterval(_layoutInterval);
      _layoutInterval = null;
    }
    _bubbleStop();
  }
   
   
  // ── A10. Pin/promote — new. Host action, auto-expiring, no manual unpin. ──
   
  async function _dotconfPinParticipant(orchestrator, participantDisplayID) {
    if (!_dotconfCanRun(orchestrator)) return; // host only, enforced server-side too
   
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
   
    var tenantId = _getTenantId(orchestrator);
   
    try {
      await _cfApi(
        'POST /' + conf.displayID + '/participant/pin?tenantId=' + tenantId,
        { participantDisplayID: participantDisplayID }
      );
      // _pinnedUntil updates via the SSE echo (see PART B) — not optimistically here.
    } catch (e) {
      console.error('[dotconf] _dotconfPinParticipant failed:', e);
    }
  }
   
   
  // ── A11. Pin countdown ring — new. Self-expires locally as a safety net. ──
   
  function _tickPinRings(orchestrator) {
    var now = Date.now();
   
    for (var [participantDisplayID, expiresAt] of _pinnedUntil) {
      if (now >= expiresAt) {
        _pinnedUntil.delete(participantDisplayID);
        _removePinRing(participantDisplayID);
        continue;
      }
      var remainingFrac = (expiresAt - now) / PIN_DURATION_MS; // 1.0 -> 0.0
      _renderPinRing(participantDisplayID, remainingFrac);
    }
  }
   
  function _renderPinRing(participantDisplayID, remainingFrac) {
    var dotEl = _getDotElement(participantDisplayID);
    if (!dotEl) return;
   
    var degrees = Math.round(remainingFrac * 360);
    dotEl.style.setProperty('--pin-ring-deg', degrees + 'deg');
    dotEl.classList.add('dotconf-pinned');
  }
   
  function _removePinRing(participantDisplayID) {
    var dotEl = _getDotElement(participantDisplayID);
    if (!dotEl) return;
    dotEl.classList.remove('dotconf-pinned');
    dotEl.style.removeProperty('--pin-ring-deg');
  }
   
  // NOTE: the pin CLICK trigger is intentionally not here. An earlier
  // version wired it as a raw click listener on the dot itself, which would
  // have broken the existing "click opens detail card" behavior. That's
  // retracted — pending the detail card's DOM structure so the trigger can
  // be a button inside that card instead. Everything else about pin (server
  // call, tier reservation, ring rendering) works regardless of how it gets
  // triggered — this is the one loose end in the whole build.
   
   
  // ── A12. _getSlotAllocation — REPLACE your existing function. ──
  // Wired to the elastic _maxRectsFor/_maxFeedDotsFor instead of fixed
  // MAX_RECTS/MAX_FEED_DOTS constants.
   
  function _getSlotAllocation(liveCount) {
    // liveCount excludes host — host always gets a rect.
    // _maxRectsFor/_maxFeedDotsFor already account for the host in their
    // return value (same convention the old fixed MAX_RECTS constant used),
    // so pass liveCount + 1.
    var totalCount   = liveCount + 1;
    var maxRects     = _maxRectsFor(totalCount);
    var maxFeedDots  = _maxFeedDotsFor(totalCount);
   
    var rectSlots    = Math.max(0, Math.min(liveCount, maxRects - 1));
    var feedDotSlots = liveCount <= (maxRects - 1)
      ? 0
      : Math.min(liveCount - rectSlots, maxFeedDots);
    return { rectSlots, feedDotSlots };
  }
   
   
  // ── A13. _tickLayout — REPLACE your existing function. ──
  // Two blocks inserted into your real tier-assignment logic: pin override
  // (Block A) and selective video subscription (Block B). Also fixes the
  // "alwaysShowAll" line to use the elastic function instead of the fixed
  // MAX_RECTS constant, so it can't drift out of sync with A12 above.
   
  function _tickLayout(orchestrator) {
    if (document.hidden) return; // tab hidden — skip entirely
   
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf?.participants) return;
   
    var canvas = document.getElementById('canvas-area');
    if (!canvas) return;
   
    var W            = canvas.offsetWidth  || 800;
    var H            = canvas.offsetHeight || 600;
    var shorter      = Math.min(W, H);
    var minDotSize   = shorter * 0.06;
    var maxRectW     = shorter * 0.38;
    var hostMinRectW = shorter * HOST_MIN_RECT_W;
    var feedDotSize  = shorter * FEED_DOT_SIZE;
   
    var hostDisplayID = _getHostDisplayID(orchestrator);
    var now           = Date.now();
   
    // ── Step 1: split participants into host + live non-host ──────────────────
    var live = conf.participants.filter(p =>
      (p.presenceState === 'live' || p.presenceState === 'audio_only') && !_dotconfIsProducerPid(orchestrator, p.displayID)
    );
   
    var levels = {};
    live.forEach(p => { levels[p.displayID] = _getAudioLevel(p.displayID); });
   
    // ── Update confirmation state ─────────────────────────────────────────────
    live.forEach(p => {
      var id    = p.displayID;
      var level = levels[id];

      _updateNoiseFloor(id, level);
      var heard = _isSpeechLevel(id, level, !!_speakingStarted[id]);
      if (heard) _slotLastActive[id] = now;
      // A short pause between words keeps the utterance going.
      var active = heard ||
        (!!_speakingStarted[id] && (now - (_slotLastActive[id] || 0)) < SPEECH_HANG_MS);

      if (active) {
        if (!_speakingStarted[id]) {
          _speakingStarted[id] = now;
          _speechHeardTicks[id] = 0;
        }
        if (heard) _speechHeardTicks[id] = (_speechHeardTicks[id] || 0) + 1;
        // Grow only for sustained sound: enough time AND enough readings that
        // were actually heard. A snap or a knock fades out after 2–3 readings;
        // pause tolerance alone would otherwise carry it past CONFIRM_MS.
        if (!_speakingConfirmed[id] &&
            (now - _speakingStarted[id]) >= CONFIRM_MS &&
            _speechHeardTicks[id] >= SPEECH_CONFIRM_TICKS) {
          _speakingConfirmed[id] = now;
        }
      } else {
        _speakingStarted[id]   = null;
        _speakingConfirmed[id] = null;
        _speechHeardTicks[id]  = 0;
      }
    });
   
    var nonHost = live.filter(p => p.displayID !== hostDisplayID);
    var { rectSlots, feedDotSlots } = _getSlotAllocation(nonHost.length);
   
    // ── Step 2: rank non-host, assign tiers ──────────────────────────────────
    var ranked = [...nonHost].sort((a, b) => {
      var aScore = _rankScore(a.displayID, levels[a.displayID], now);
      var bScore = _rankScore(b.displayID, levels[b.displayID], now);
      return bScore - aScore;
    });
   
    // FIXED: was `nonHost.length <= (MAX_RECTS - 1)` — now uses the same
    // elastic function as rectSlots/feedDotSlots so they can't disagree.
    var alwaysShowAll = nonHost.length <= (_maxRectsFor(nonHost.length + 1) - 1);
   
    var rectSet = new Set(
      alwaysShowAll
        ? nonHost.map(p => p.displayID)
        : ranked
            .slice(0, rectSlots)
            .filter(p => {
              var id = p.displayID;
              var isConfirmed = !!_speakingConfirmed[id];
              var isSticky    = (now - (_slotLastActive[id] || 0)) < STICKY_MS &&
                                  _getDotElement(id)?.dataset.tier === 'rect';
              return isConfirmed || isSticky;
            })
            .map(p => p.displayID)
    );
   
    var feedDotSet = new Set(
      ranked
        .slice(rectSlots, rectSlots + feedDotSlots)
        .filter(p => {
          var id = p.displayID;
          var isConfirmed = !!_speakingConfirmed[id];
          var isSticky    = (now - (_slotLastActive[id] || 0)) < STICKY_MS &&
                              _getDotElement(id)?.dataset.tier === 'feedDot';
          return isConfirmed || isSticky;
        })
        .map(p => p.displayID)
    );
   
    // ═══════════════════════════════════════════════════════════════════════
    // BLOCK A — pin override. Guaranteed feed-dot slot for pinned
    // participants regardless of audio confirmation. Never downgrades
    // someone already in rectSet. Evicts the lowest-ranked NON-pinned
    // feed-dot occupant if capacity is exceeded — never a pinned one.
    // ═══════════════════════════════════════════════════════════════════════
   
    var pinnedNonHostIds = nonHost
      .map(p => p.displayID)
      .filter(id => _pinnedUntil.has(id) && _pinnedUntil.get(id) > now);
   
    pinnedNonHostIds.forEach(id => {
      if (!rectSet.has(id)) {
        feedDotSet.add(id);
      }
    });
   
    if (feedDotSet.size > feedDotSlots) {
      var evictable = [...feedDotSet]
        .filter(id => !pinnedNonHostIds.includes(id))
        .sort((a, b) => _rankScore(a, levels[a] || 0, now) - _rankScore(b, levels[b] || 0, now));
   
      var overflow = feedDotSet.size - feedDotSlots;
      for (var i = 0; i < overflow && i < evictable.length; i++) {
        feedDotSet.delete(evictable[i]);
      }
    }
   
    // ── Confirming set: speaking, but not yet for CONFIRM_MS ─────────────────
    var confirmingSet = new Set(
      live
        .filter(p => {
          var id = p.displayID;
          return _speakingStarted[id] &&
                 !_speakingConfirmed[id] &&
                 !rectSet.has(id) &&
                 !feedDotSet.has(id);
        })
        .map(p => p.displayID)
    );

    // ═══════════════════════════════════════════════════════════════════════
    // SHOW MODE — the show layer replaces the bubble canvas for this call.
    // ═══════════════════════════════════════════════════════════════════════
    if (_dotconfIsShow(conf)) {
      var showNeeds = _showTick(orchestrator, conf, {
        now: now, live: live, confirmingSet: confirmingSet, hostDisplayID: hostDisplayID
      });
      _dotconfSyncVideo(orchestrator, conf, showNeeds.ids, showNeeds.full);
      _tickPinRings(orchestrator);
      return;
    }
    if (_show) _showTeardown();

    // ═══════════════════════════════════════════════════════════════════════
    // BUBBLE LAYOUT — hand the tier decisions to the bubble engine, which
    // turns them into weights and shapes. Runs before video planning because
    // the top speakers' tiles also want full-quality video.
    // ═══════════════════════════════════════════════════════════════════════

    var myId     = _cachedMyId;
    var hostLive = !!hostDisplayID && live.some(p => p.displayID === hostDisplayID);

    var confirmedIds = new Set(
      live.filter(p => _speakingConfirmed[p.displayID]).map(p => p.displayID)
    );
    var videoishIds = new Set([...rectSet, ...feedDotSet]);

    var tileIds = _bubbleUpdate(orchestrator, conf, {
      now:           now,
      hostDisplayID: hostDisplayID,
      hostLive:      hostLive,
      confirmedIds:  confirmedIds,
      confirmingSet: confirmingSet,
      pinnedIds:     new Set(pinnedNonHostIds),
      videoishIds:   videoishIds
    });

    // Everyone shown with live video — including me (my own tile uses my
    // local stream, so I'm never pulled from the SFU).
    var videoTierIds = new Set(videoishIds);
    if (hostLive) videoTierIds.add(hostDisplayID);
    tileIds.forEach(id => videoTierIds.add(id));

    var fullQualityIds = new Set([...rectSet, ...tileIds]);
    if (hostDisplayID) fullQualityIds.add(hostDisplayID);
    _dotconfSyncVideo(orchestrator, conf, videoTierIds, fullQualityIds);

    // ── Look of each bubble (video / initials / presence colours) ────────────
    // Sizes and positions are animated by the bubble engine, not here.
    _bubbleApplyLooks(orchestrator, conf, videoTierIds, tileIds, myId);

    _tickPinRings(orchestrator);
  }
   
   
  // ═══════════════════════════════════════════════════════════════════════
  // BLOCK B — selective video subscription. Only participants shown with
  // video get a pulled video track. Diffed against last tick's set — only
  // pulls/closes on actual changes.
  //   wantIds:  everyone this screen shows with video (may include me)
  //   fullIds:  of those, who is shown large (full quality, not the 'q' layer)
  // ═══════════════════════════════════════════════════════════════════════
  function _dotconfSyncVideo(orchestrator, conf, wantIds, fullIds) {
    var desiredVideoIds = new Set();
    wantIds.forEach(id => { if (id !== _cachedMyId) desiredVideoIds.add(id); });

    var tenantId      = _getTenantId(orchestrator);
    var confDisplayID = conf.displayID;

    desiredVideoIds.forEach(id => {
      if (!_videoSubscribedTier.has(id)) {
        var tier = fullIds.has(id) ? 'rect' : 'feedDot';
        _subscribeVideoForParticipant(orchestrator, tenantId, confDisplayID, id, tier)
          .catch(e => console.error('[dotconf] tier-driven subscribe failed for', id, e));
      }
    });
    _videoSubscribedTier.forEach(id => {
      if (!desiredVideoIds.has(id)) {
        _unsubscribeVideoForParticipant(orchestrator, tenantId, confDisplayID, id)
          .catch(e => console.error('[dotconf] tier-driven unsubscribe failed for', id, e));
      }
    });
    _videoSubscribedTier = desiredVideoIds; // set synchronously — don't wait for async completion
  }

  // ── A14. Host-as-participant — new. ──
  // Auto-creates the host's own participant row right after a conference is
  // created, with displayID FORCED to currentPath[0].displayID (see
  // _getHostDisplayID) rather than a fresh random one. Can't go through
  // addItem() — it unconditionally mints a new ID whenever the entity config
  // has an ID field, which participant does.
  //
  // Hooks db.saveEntityData (not the add-form) to get direct access to the
  // exact conference object addItem just built and saved.
   
  function _dotconfInstallHostParticipantHook(orchestrator) {
    if (!orchestrator.db || orchestrator.db._dotconfSaveHooked) return;
    orchestrator.db._dotconfSaveHooked = true;
   
    var origSave = orchestrator.db.saveEntityData.bind(orchestrator.db);
   
    orchestrator.db.saveEntityData = async function(entityPath, data, isUpdate) {
      // NEW — force presenceState to "added" on brand-new, non-host
      // participants. Originally this only filled in a MISSING value, but
      // testing showed presenceState arrives already set to "invited" —
      // something upstream (likely ensureBaseEntityFields) actively sets
      // it, rather than leaving it blank. So this now unconditionally
      // overwrites it for real participant creates.
      //
      // The isHost exclusion matters: _dotconfCreateHostParticipant also
      // creates a participant through this same saveEntityData call, and
      // deliberately sets presenceState to "invited" for the host (see that
      // function's own comment on why "added" is wrong there) — this guard
      // makes sure that value survives rather than getting clobbered here.
      if (!isUpdate && data?.entityType === 'participant' && !data.isHost && !data.isProducer) {   // the owner's own row (host or producer) keeps its state
        data.presenceState = 'added';
      }
   
      var result = await origSave(entityPath, data, isUpdate);

      // Role picked in the Add Participant form (or a CSV column): the row's "role" is
      // only a request — the server's crew record is what counts, so set that now.
      if (data?.entityType === 'participant' && orchestrator.currentApp?.id === 'conf' &&
          (data.role === 'host' || data.role === 'producer') && data.displayID &&
          _dotconfRoleOf(orchestrator, data.displayID) !== data.role && _dotconfCanRun(orchestrator)) {
        _dotconfCrewKey(orchestrator, data.displayID, data.role, { link: false })
          .catch(e => { console.error('[dotconf] setting the role failed:', e); _showError('Saved, but the role couldn’t be set — try again from their dot (Edit).'); });
      }

      if (!isUpdate && data?.entityType === 'conference' && orchestrator.currentApp?.id === 'conf') {
        try {
          await _dotconfCreateHostParticipant(orchestrator, data);
        } catch (e) {
          console.error('[dotconf] auto-create host participant failed:', e);
          // Not fatal to conference creation — that save already succeeded.
          // Worst case, the host's own row is missing and they can't join
          // their own call, needing manual follow-up.
        }
      }
   
      return result;
    };
  }

   
  async function _dotconfCreateHostParticipant(orchestrator, conferenceItem) {
    var hostDisplayID = orchestrator.currentPath?.[0]?.displayID;
    var hostRawID     = orchestrator.currentPath?.[0]?.id;
    if (!hostDisplayID || !hostRawID) {
      console.error('[dotconf] cannot create host participant — no host in currentPath');
      return;
    }
   
    // ASSUMPTION: field name for the host/tenant's own display name, inferred
    // from addItem's own fallback chain for the root entity. Confirm this is
    // right for however the host's name is actually stored.
    var hostName = orchestrator.data?.items?.[0]?.name
                || orchestrator.data?.items?.[0]?.orgname
                || 'Host';
   
    var entityConfig = await orchestrator.getEntityConfig('participant');
    var readField  = entityConfig?.fields?.find(f => f.name === 'readAccess');
    var writeField = entityConfig?.fields?.find(f => f.name === 'writeAccess');
   
    var hostParticipant = {
      ID: hostRawID,
      displayID: hostDisplayID,           // ← the forced field — must match _getHostDisplayID's expectation
      entityType: 'participant',
      timestamp: Date.now(),
      hidden: false,
      hashed: false,
      readAccess:  readField?.default  || 'parent',
      writeAccess: writeField?.default || 'any',
      name: hostName,
      isHost: conferenceItem?.ownerRole !== 'producer',
      isProducer: conferenceItem?.ownerRole === 'producer',
      presenceState: 'invited' // normal _joinDotConf flow (session/new → markJoining) transitions this once the host actually joins
    };
   
    // Reuse the platform's own base-field filler for fidelity.
    if (typeof orchestrator.ensureBaseEntityFields === 'function') {
      orchestrator.ensureBaseEntityFields(hostParticipant, 'participant', entityConfig);
    }
   
    // NOTE: addItem also calls this.processItemID(newItem, entityType) on
    // every normally-created item. Deliberately NOT called here — unknown
    // whether it re-derives/reformats displayID/ID, which would silently
    // defeat the one guarantee this function exists to provide. If it only
    // touches something harmless (a dotLabel?) without touching the IDs,
    // it's safe to add back in — worth confirming first.
   
    var tenantSegment = orchestrator.currentPath[0].id || orchestrator.currentPath[0].displayID;
    var entityPath = [
      'apps',
      orchestrator.currentApp.id,
      tenantSegment,
      conferenceItem.displayID,
      hostParticipant.displayID
    ].join('/');
   
    // conferenceItem is the SAME object already living in
    // orchestrator.data.items[0].conferences (addItem pushed it there before
    // saving) — mutating it here updates the real tree in place.
    if (!conferenceItem.participants) conferenceItem.participants = [];
    conferenceItem.participants.push(hostParticipant);
   
    await orchestrator.db.saveEntityData(entityPath, hostParticipant, false);
   
    console.log('[dotconf] auto-created host participant — conf:' + conferenceItem.displayID + ' host:' + hostDisplayID);
  }

  
  
  // ─────────────────────────────────────────────────────────────────────────────
  // Call controls — fixed bottom bar, independent of tile position.
  // Built once when the local participant goes live. Desktop: always visible
  // (or hover-reveal, see CONTROLS_ALWAYS_VISIBLE below). Mobile: tap canvas
  // to reveal, auto-hides after inactivity.
  // ─────────────────────────────────────────────────────────────────────────────

  var CONTROLS_ALWAYS_VISIBLE = true; // set false to require hover/tap-reveal on all platforms
  var CONTROLS_AUTOHIDE_MS    = 4000;
  var _controlsHideTimer      = null;
  var _controlsBarEl          = null;
  var _micBtnEl    = null;
  var _cameraBtnEl = null;

  function _renderCallControls(orchestrator) {
    if (_controlsBarEl) return;

    var bar = document.createElement('div');
    bar.id = 'dotconf-controls-bar';
    bar.style.cssText = `
      position: fixed;
      bottom: 24px; left: 50%;
      transform: translateX(-50%);
      display: flex; gap: 12px;
      padding: 10px 16px;
      background: rgba(0,0,0,0.6);
      border-radius: 32px;
      z-index: 1000;
      opacity: ${CONTROLS_ALWAYS_VISIBLE ? '1' : '0'};
      pointer-events: ${CONTROLS_ALWAYS_VISIBLE ? 'auto' : 'none'};
      transition: opacity 0.2s ease;
    `;

    var micBtn    = _makeControlButton('mic', () => _toggleLocalAudio(orchestrator));
    var cameraBtn = _makeControlButton('camera', () => _toggleLocalVideo(orchestrator));
    var leaveBtn  = _makeControlButton('leave', () => _confirmAndLeave(orchestrator), true);

    var shareBtn = _makeControlButton('share', () => _onShareButtonClick(orchestrator));
    if (!_dotconfCanShareScreen()) shareBtn.style.display = 'none';   // e.g. iOS / most mobile browsers

    bar.appendChild(micBtn);
    bar.appendChild(cameraBtn);
    bar.appendChild(shareBtn);
    bar.appendChild(leaveBtn);

    _shareBtnEl = shareBtn;
    _updateShareButton(orchestrator);
    clearInterval(_shareBtnTimer);
    _shareBtnTimer = setInterval(() => _updateShareButton(orchestrator), 1000);
    
    document.body.appendChild(bar);
    _controlsBarEl = bar;
    _dotconfAutoHideControls(bar);
    _micBtnEl      = micBtn;
    _cameraBtnEl   = cameraBtn;

    if (!CONTROLS_ALWAYS_VISIBLE) {
      var canvas = document.getElementById('canvas-area');
      if (canvas) {
        canvas.addEventListener('mouseenter', () => _showControls());
        canvas.addEventListener('mouseleave', () => _hideControls());
        canvas.addEventListener('click', (e) => {
          if (e.target.closest('#dotconf-controls-bar')) return;
          _showControls();
          clearTimeout(_controlsHideTimer);
          _controlsHideTimer = setTimeout(() => _hideControls(), CONTROLS_AUTOHIDE_MS);
        });
      }
    }
  }

  function _removeCallControls() {
    if (_controlsBarEl) {
      _dotconfStopAutoHideControls();
      _controlsBarEl.remove();
      _controlsBarEl = null;
    }
    clearTimeout(_controlsHideTimer);
    
    clearInterval(_shareBtnTimer);
    _shareBtnTimer = null;
    _shareBtnEl = null;
  }

  function _showControls() {
    if (!_controlsBarEl) return;
    _controlsBarEl.style.opacity = '1';
    _controlsBarEl.style.pointerEvents = 'auto';
  }

  function _hideControls() {
    if (!_controlsBarEl) return;
    _controlsBarEl.style.opacity = '0';
    _controlsBarEl.style.pointerEvents = 'none';
  }

  function _makeControlButton(kind, onClick, isDanger) {
    var btn = document.createElement('button');
    btn.className = 'dotconf-control-btn dotconf-control-' + kind;
    btn.style.cssText = `
      width: 44px; height: 44px;
      border-radius: 50%;
      border: none;
      display: flex; align-items: center; justify-content: center;
      cursor: pointer;
      background: ${isDanger ? '#e03131' : 'rgba(255,255,255,0.15)'};
      color: #fff;
    `;
    btn.innerHTML = _controlIconSvg(kind);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  function _controlIconSvg(kind, isOff) {
    var icons = {
      share: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/><path d="M12 13V8M9.5 10.5 12 8l2.5 2.5"/></svg>',
      mic:       '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>',
      'mic-off': '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23c.56-.98.9-2.09.9-3.28zm-4.02.17c0-.06.02-.11.02-.17V5c0-1.66-1.34-3-3-3S9 3.34 9 5v.18l5.98 5.99zM4.27 3L3 4.27l6.01 6.01V11c0 1.66 1.33 3 2.99 3 .22 0 .44-.03.65-.08l1.66 1.66c-.71.33-1.5.52-2.31.52-2.76 0-5.3-2.1-5.3-5.1H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.54-.9L19.73 21 21 19.73 4.27 3z"/></svg>',
      camera:       '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z"/></svg>',
      'camera-off': '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M21 6.5l-4 4V7a1 1 0 0 0-1-1H9.83l-2-2H16a1 1 0 0 1 1 1v3.5l4-4v11l-1.17-1.17L21 6.5zM3.27 2L2 3.27 4.73 6H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12c.2 0 .39-.06.54-.16L19.73 21 21 19.73 3.27 2zM6 8.27L13.73 16H6V8.27z"/></svg>',
      leave:  '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a1.003 1.003 0 0 1 0-1.41C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.1-.7-.28-.79-.73-1.68-1.36-2.66-1.85a.996.996 0 0 1-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z"/></svg>'
    };
    return icons[isOff ? kind + '-off' : kind] || icons[kind] || '';
  }
  
  var _ctrlAutoHide = null;

  function _dotconfAutoHideControls(bar) {
    _dotconfStopAutoHideControls();
    if (!bar) return;
    // Touch screens have no mouse to bring a thinned bar back: keep mic / camera / leave visible.
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches && !window.matchMedia('(pointer: fine)').matches) return;
    var base  = bar.style.transform || '';   // keep any existing centring transform
    var state = { bar: bar, base: base, thin: false, timer: null };

    bar.style.transformOrigin = 'center bottom';
    bar.style.transition = (bar.style.transition ? bar.style.transition + ', ' : '') + 'transform .25s ease';

    function expand() {
      clearTimeout(state.timer); state.timer = null;
      if (state.thin) { state.thin = false; bar.style.transform = base; }
    }
    function collapseSoon(ms) {
      if (state.timer) return;
      state.timer = setTimeout(() => {
        state.timer = null;
        if (bar.matches(':hover')) return collapseSoon(1500);
        state.thin = true;
        bar.style.transform = base + ' scaleY(' + (3 / Math.max(bar.offsetHeight, 3)) + ')';
      }, ms);
    }
    state.onMove = e => {
      var r = bar.getBoundingClientRect();
      var near = e.clientX >= r.left - 10 && e.clientX <= r.right + 10 &&
                 e.clientY >= r.top - (state.thin ? 20 : 10) && e.clientY <= r.bottom + 10;
      if (near) expand(); else if (!state.thin) collapseSoon(2500);
    };
    document.addEventListener('mousemove', state.onMove, { passive: true });
    _ctrlAutoHide = state;
    collapseSoon(4000);   // show fully on join, thin out after 4 s
  }

  function _dotconfStopAutoHideControls() {
    if (!_ctrlAutoHide) return;
    var s = _ctrlAutoHide;
    clearTimeout(s.timer);
    document.removeEventListener('mousemove', s.onMove);
    s.bar.style.transform = s.base;
    _ctrlAutoHide = null;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // Screen share — one sharer at a time. Published as extra sendonly
  // transceivers on our existing peer connection; viewers pull it like any
  // other track. All SDP work goes through _negotiationQueue.
  // ─────────────────────────────────────────────────────────────────────────────

  var SCREEN_STRIP_H = 150;       // "Full" layout: height of the participant strip under the screen
  var _shareBtnEl        = null;
  var _shareBtnTimer     = null;
  var _myScreen          = null;  // { stream, videoTx, audioTx, layout } — while WE are sharing
  var _activeShare       = null;  // { participantDisplayID, cfSessionId, screenTrackId, screenAudioTrackId, layout }
  var _rosterShare       = null;  // share found in the roster snapshot (late join)
  var _screenRecv        = null;  // { txs, stream, videoId, audioId } — what we pulled as a viewer
  var _screenPullExpect  = null;  // set while a screen pull is negotiating (see ontrack guard)
  var _stageEl           = null;
  var _canvasSaved       = null;
  var _floatPos          = null;
  var _stageResizeTimer  = null;

  function _dotconfCanShareScreen() {
    return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
  }

  function _dotconfCanShareAudio() {
    var ua = navigator.userAgent;
    return /Chrome\/|Edg\//.test(ua) && !/Firefox\/|OPR\//.test(ua); // Chromium: tab audio (+ system audio on Windows)
  }

  function _dotconfNameOf(orchestrator, pid) {
    var c = _getCurrentDotConf(orchestrator);
    var p = (c?.participants || []).find(x => x.displayID === pid);
    return (p && p.name) || 'Someone';
  }

  function _dotconfInCallCount(orchestrator) {
    var c = _getCurrentDotConf(orchestrator);
    return (c?.participants || []).filter(p =>
      ['joining', 'live', 'audio_only', 'listening'].includes(p.presenceState)).length;
  }

  function _queueNegotiation(fn) {
    _negotiationQueue = _negotiationQueue.then(fn, fn);
    return _negotiationQueue;
  }

  // ── Share button ──────────────────────────────────────────────────────────────

  function _updateShareButton(orchestrator) {
    var btn = _shareBtnEl;
    if (!btn) return;
    var mine   = !!_myScreen;
    var other  = !!(_activeShare && _activeShare.participantDisplayID !== _cachedMyId);
    // In a show the host presents to the stage (and the recording), even alone.
    var showHost = _dotconfIsShow(_getCurrentDotConf(orchestrator)) && _dotconfCanRun(orchestrator);
    var enough = showHost || _dotconfInCallCount(orchestrator) >= 2;
    var enabled = mine || (!other && enough);

    var title = mine && showHost ? 'Stop presenting'
              : !mine && !other && showHost ? 'Present a screen, window or tab'
              : mine   ? 'Stop sharing'
              : other  ? _dotconfNameOf(orchestrator, _activeShare.participantDisplayID) + ' is sharing'
              : !enough ? 'Available once someone else joins'
              : 'Share your screen';

    btn.disabled = !enabled;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.style.opacity    = enabled ? '1' : '0.4';
    btn.style.cursor     = enabled ? 'pointer' : 'not-allowed';
    btn.style.background = mine ? '#4c6ef5' : 'rgba(255,255,255,0.15)';
  }

  function _onShareButtonClick(orchestrator) {
    var showHost = _dotconfIsShow(_getCurrentDotConf(orchestrator)) && _dotconfCanRun(orchestrator);
    if (_myScreen) { if (showHost) _presStop(orchestrator); else _stopScreenShare(orchestrator); return; }
    if (_shareBtnEl && _shareBtnEl.disabled) return;
    if (showHost) { _presAddScreen(orchestrator); return; }   // straight to the browser's picker (needs this click)
    _openSharePicker(orchestrator);
  }

  // ── Layout picker (before sharing) ────────────────────────────────────────────

  var DOTCONF_LAYOUT_ICONS = {
    full:  '<rect x="1" y="1" width="46" height="30" rx="3" fill="#4c6ef5"/><rect x="1" y="26" width="46" height="5" rx="1" fill="#b2bec3"/>',
    split: '<rect x="1" y="1" width="22" height="30" rx="3" fill="#b2bec3"/><rect x="25" y="1" width="22" height="30" rx="3" fill="#4c6ef5"/>',
    float: '<rect x="1" y="1" width="46" height="30" rx="3" fill="#b2bec3"/><rect x="27" y="17" width="17" height="11" rx="2" fill="#4c6ef5"/>'
  };
  var DOTCONF_LAYOUT_LABELS = { full: 'Full', split: 'Split', float: 'Floating' };

  function _openSharePicker(orchestrator) {
    if (document.getElementById('dotconf-share-picker')) return;
    var chosen = 'split';

    var overlay = document.createElement('div');
    overlay.id = 'dotconf-share-picker';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:2000;display:flex;align-items:center;justify-content:center;padding:16px;';

    var card = document.createElement('div');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Share your screen');
    card.style.cssText = 'background:#fff;border-radius:12px;padding:20px;width:100%;max-width:380px;box-shadow:0 8px 32px rgba(0,0,0,0.3);';

    var title = document.createElement('div');
    title.textContent = 'Share your screen';
    title.style.cssText = 'font-size:16px;font-weight:700;color:#2d3436;margin-bottom:4px;';
    var sub = document.createElement('div');
    sub.textContent = 'How should everyone see it?';
    sub.style.cssText = 'font-size:13px;color:#636e72;margin-bottom:14px;';

    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;margin-bottom:14px;';
    var cards = {};
    Object.keys(DOTCONF_LAYOUT_ICONS).forEach(function(k) {
      var b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = '<svg width="48" height="32" viewBox="0 0 48 32" aria-hidden="true">' + DOTCONF_LAYOUT_ICONS[k] + '</svg>' +
                    '<div style="font-size:12px;font-weight:600;margin-top:6px;color:#2d3436;">' + DOTCONF_LAYOUT_LABELS[k] + '</div>';
      b.style.cssText = 'flex:1;padding:10px 4px;border-radius:10px;background:#fff;cursor:pointer;display:flex;flex-direction:column;align-items:center;';
      b.onclick = () => { chosen = k; paint(); };
      cards[k] = b;
      row.appendChild(b);
    });
    function paint() {
      Object.keys(cards).forEach(k => {
        cards[k].style.border = (k === chosen) ? '2px solid #4c6ef5' : '2px solid #dfe6e9';
        cards[k].setAttribute('aria-pressed', k === chosen ? 'true' : 'false');
      });
    }
    paint();

    if (_dotconfIsShow(_getCurrentDotConf(orchestrator))) {
      row.style.display = 'none';
      sub.textContent = 'The host decides when your screen goes on stage.';
    }

    var audioWrap = null, audioBox = null;
    if (_dotconfCanShareAudio()) {
      audioWrap = document.createElement('label');
      audioWrap.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:13px;color:#2d3436;margin-bottom:16px;cursor:pointer;';
      audioBox = document.createElement('input');
      audioBox.type = 'checkbox';
      audioWrap.append(audioBox, document.createTextNode('Also share audio (tick "Share audio" in the next window)'));
    }

    var btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;';
    var cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:8px 14px;border-radius:8px;border:1px solid #dfe6e9;background:#fff;color:#2d3436;font-weight:600;cursor:pointer;';
    var go = document.createElement('button');
    go.textContent = 'Choose what to share';
    go.style.cssText = 'padding:8px 14px;border-radius:8px;border:none;background:#4c6ef5;color:#fff;font-weight:600;cursor:pointer;';

    var close = () => overlay.remove();
    cancel.onclick = close;
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
    // getDisplayMedia must run inside this click — _startScreenShare calls it before any other await.
    go.onclick = () => { close(); _startScreenShare(orchestrator, chosen, !!(audioBox && audioBox.checked)); };

    btns.append(cancel, go);
    card.append(title, sub, row);
    if (audioWrap) card.appendChild(audioWrap);
    card.appendChild(btns);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  // ── Sharer side ───────────────────────────────────────────────────────────────

  // given: a ready-made stream to publish instead of asking for a screen (the
  // presentation tray's canvas). Returns true once the share is live.
  async function _startScreenShare(orchestrator, layout, wantAudio, given) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_peerConnection || !_mySessionId) return false;
    var tenantId = _getTenantId(orchestrator);

    var stream = given || null;
    if (!stream) try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 15, max: 30 } },
        audio: wantAudio,
        systemAudio: wantAudio ? 'include' : 'exclude'
      });
    } catch (e) {
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') {
        console.error('[dotconf] getDisplayMedia failed:', e);
        _showError('Could not start screen sharing.');
      }
      return false; // user cancelled the browser's picker — nothing to do
    }

    var vTrack = stream.getVideoTracks()[0];
    var aTrack = stream.getAudioTracks()[0] || null;
    if (!given && 'contentHint' in vTrack) vTrack.contentHint = 'detail'; // favour sharp text over smooth motion

    try {
      await _queueNegotiation(async function() {
        var videoTx = _peerConnection.addTransceiver(vTrack, { direction: 'sendonly', streams: [stream] });
        var audioTx = aTrack ? _peerConnection.addTransceiver(aTrack, { direction: 'sendonly', streams: [stream] }) : null;
        var offer = await _peerConnection.createOffer();
        await _peerConnection.setLocalDescription(offer);
        try {
          var resp = await _cfApi('POST /' + conf.displayID + '/screen/start?tenantId=' + tenantId, {
            sessionId: _mySessionId,
            offerSdp:  _peerConnection.localDescription.sdp,
            videoMid:  videoTx.mid,
            audioMid:  audioTx ? audioTx.mid : null,
            layout:    layout
          });
          await _peerConnection.setRemoteDescription({ type: 'answer', sdp: resp.answerSdp });
          _myScreen = { stream: stream, videoTx: videoTx, audioTx: audioTx, layout: layout };
        } catch (err) {
          try { await _peerConnection.setLocalDescription({ type: 'rollback' }); } catch (_) {}
          [videoTx, audioTx].forEach(tx => { if (tx) { try { tx.stop(); } catch (_) {} } });
          throw err;
        }
        // Bitrate/framerate cap — only valid once the sender has been negotiated.
        try {
          var p = videoTx.sender.getParameters();
          if (!p.encodings || !p.encodings.length) p.encodings = [{}];
          p.encodings[0].maxBitrate   = 2500000;
          p.encodings[0].maxFramerate = 15;
          await videoTx.sender.setParameters(p);
        } catch (_) { /* best effort */ }
      });
    } catch (e) {
      if (!given) stream.getTracks().forEach(t => t.stop());
      var busy = /\b409\b/.test(String(e && e.message));
      console.error('[dotconf] screen share failed:', e);
      _showError(busy ? 'Someone else is already sharing.' : 'Could not start screen sharing — please try again.');
      _updateShareButton(orchestrator);
      return false;
    }

    if (!given) vTrack.onended = () => _stopScreenShare(orchestrator); // browser's own "Stop sharing" bar
    _renderSharerBanner(orchestrator);
    _updateShareButton(orchestrator);
    return true;
  }

  async function _stopScreenShare(orchestrator) {
    if (!_myScreen) return;
    var mine = _myScreen;
    _myScreen = null;
    mine.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    _removeSharerBanner();
    _updateShareButton(orchestrator);

    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_mySessionId) return;
    var tenantId = _getTenantId(orchestrator);
    await _queueNegotiation(async function() {
      try {
        await _cfApi('POST /' + conf.displayID + '/screen/stop?tenantId=' + tenantId, { sessionId: _mySessionId });
      } catch (e) {
        console.warn('[dotconf] screen/stop failed:', e);
      }
      [mine.videoTx, mine.audioTx].forEach(tx => { if (tx) { try { tx.stop(); } catch (_) {} } });
    });
  }

  async function _setShareLayout(orchestrator, layout) {
    if (!_myScreen || _myScreen.layout === layout) return;
    var conf = _getCurrentDotConf(orchestrator);
    try {
      await _cfApi('POST /' + conf.displayID + '/screen/layout?tenantId=' + _getTenantId(orchestrator),
        { sessionId: _mySessionId, layout: layout });
      _myScreen.layout = layout;
      _renderSharerBanner(orchestrator);
    } catch (e) {
      console.error('[dotconf] screen layout change failed:', e);
      _showError('Could not change the layout.');
    }
  }

  function _renderSharerBanner(orchestrator) {
    if (!_myScreen) { _removeSharerBanner(); return; }
    var inShow = _dotconfIsShow(_getCurrentDotConf(orchestrator));
    if (inShow && _dotconfCanRun(orchestrator)) { _removeSharerBanner(); return; }   // the presentation tray has the controls
    var bar = document.getElementById('dotconf-sharer-banner');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'dotconf-sharer-banner';
      bar.setAttribute('role', 'status');
      bar.style.cssText = 'position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:1100;display:flex;align-items:center;gap:10px;padding:6px 8px 6px 14px;background:#2d3436;color:#fff;border-radius:20px;font-size:13px;box-shadow:0 4px 16px rgba(0,0,0,0.25);max-width:calc(100vw - 32px);flex-wrap:wrap;';
      document.body.appendChild(bar);
    }
    bar.innerHTML = '';
    var label = document.createElement('span');
    label.textContent = inShow ? "You're sharing your screen — the host can put it on stage" : "You're sharing your screen";
    bar.appendChild(label);
    if (inShow) {
      var stopG = document.createElement('button');
      stopG.type = 'button';
      stopG.textContent = 'Stop';
      stopG.style.cssText = 'border:none;border-radius:14px;padding:5px 12px;font-size:12px;font-weight:600;cursor:pointer;background:#e03131;color:#fff;';
      stopG.onclick = () => _stopScreenShare(orchestrator);
      bar.appendChild(stopG);
      return;
    }

    var seg = document.createElement('div');
    seg.style.cssText = 'display:flex;background:rgba(255,255,255,0.12);border-radius:14px;padding:2px;';
    Object.keys(DOTCONF_LAYOUT_LABELS).forEach(function(k) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = DOTCONF_LAYOUT_LABELS[k];
      var on = _myScreen.layout === k;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.style.cssText = 'border:none;border-radius:12px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;' +
        (on ? 'background:#fff;color:#2d3436;' : 'background:transparent;color:#fff;');
      b.onclick = () => _setShareLayout(orchestrator, k);
      seg.appendChild(b);
    });
    bar.appendChild(seg);

    var stop = document.createElement('button');
    stop.type = 'button';
    stop.textContent = 'Stop';
    stop.style.cssText = 'border:none;border-radius:14px;padding:5px 12px;font-size:12px;font-weight:600;cursor:pointer;background:#e03131;color:#fff;';
    stop.onclick = () => _stopScreenShare(orchestrator);
    bar.appendChild(stop);
  }

  function _removeSharerBanner() {
    document.getElementById('dotconf-sharer-banner')?.remove();
  }

  // ── Viewer side ───────────────────────────────────────────────────────────────

  function _onScreenEvent(orchestrator, s) {
    if (s.active) {
      var trackChanged = !_activeShare || _activeShare.screenTrackId !== s.screenTrackId;
      _activeShare = {
        participantDisplayID: s.participantDisplayID, cfSessionId: s.cfSessionId,
        screenTrackId: s.screenTrackId, screenAudioTrackId: s.screenAudioTrackId || null,
        layout: s.layout || 'split'
      };
      if (s.participantDisplayID === _cachedMyId) {
        if (_myScreen) { _myScreen.layout = _activeShare.layout; _renderSharerBanner(orchestrator); }
      } else if (orchestrator._dotconfCallLive) {
        if (trackChanged) { _dropScreenRecv(orchestrator); _pullScreen(orchestrator, _activeShare); }
        else _renderScreenStage(orchestrator); // layout change only
      }
    } else {
      if (_activeShare && _activeShare.participantDisplayID === s.participantDisplayID) {
        _activeShare = null;
        _dropScreenRecv(orchestrator);
      }
      if (s.participantDisplayID === _cachedMyId && _myScreen) {
        // Server ended our share (e.g. after a long disconnect) — clean up locally.
        var mine = _myScreen; _myScreen = null;
        mine.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
        _removeSharerBanner();
      }
    }
    _rosterShare = null;
    _updateShareButton(orchestrator);
  }

  function _dotconfResumeShare(orchestrator) {
    if (_rosterShare && !_activeShare) _onScreenEvent(orchestrator, _rosterShare);
  }

  function _pullScreen(orchestrator, share) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_peerConnection || !_mySessionId) return;
    var tenantId = _getTenantId(orchestrator);
    var tracks = [{ trackName: share.screenTrackId, sessionId: share.cfSessionId }];
    if (share.screenAudioTrackId) tracks.push({ trackName: share.screenAudioTrackId, sessionId: share.cfSessionId });

    _queueNegotiation(async function() {
      if (!_activeShare || _activeShare.screenTrackId !== share.screenTrackId) return; // superseded meanwhile
      var expect = { captured: [] };
      _screenPullExpect = expect;
      try {
        var pullResp = await _cfApi('POST /' + conf.displayID + '/tracks/pull?tenantId=' + tenantId,
          { sessionId: _mySessionId, tracks: tracks });
        await _peerConnection.setRemoteDescription({ type: 'offer', sdp: pullResp.offerSdp });
        var answer = await _peerConnection.createAnswer();
        await _peerConnection.setLocalDescription(answer);
        await _cfApi('PUT /' + conf.displayID + '/tracks/renegotiate?tenantId=' + tenantId,
          { sessionId: _mySessionId, answerSdp: answer.sdp });
      } catch (e) {
        console.error('[dotconf] screen pull failed:', e);
        return;
      } finally {
        _screenPullExpect = null;
      }
      if (!_activeShare || _activeShare.screenTrackId !== share.screenTrackId) return; // ended while negotiating
      _screenRecv = {
        txs:     expect.captured.map(ev => ev.transceiver),
        stream:  new MediaStream(expect.captured.map(ev => ev.track)),
        videoId: share.screenTrackId,
        audioId: share.screenAudioTrackId
      };
      _renderScreenStage(orchestrator);
    });
  }

  function _dropScreenRecv(orchestrator) {
    _clearScreenStage(orchestrator);
    var recv = _screenRecv;
    _screenRecv = null;
    if (!recv || !_peerConnection) return;

    var conf = _getCurrentDotConf(orchestrator);
    var closeList = recv.txs
      .filter(tx => tx.mid && tx.receiver && tx.receiver.track)
      .map(tx => ({ trackName: tx.receiver.track.kind === 'audio' ? recv.audioId : recv.videoId, mid: tx.mid }));
    if (!conf || !closeList.length) return;

    _queueNegotiation(async function() {
      try {
        // No speakingSec → never treated as a leave.
        await _cfApi('PUT /' + conf.displayID + '/tracks/close?tenantId=' + _getTenantId(orchestrator),
          { sessionId: _mySessionId, tracks: closeList });
      } catch (e) {
        console.warn('[dotconf] closing pulled screen tracks failed (harmless if the share already ended):', e);
      }
    });
  }

  // ── Stage: where viewers see the shared screen ────────────────────────────────
  
  var _relayoutTimer = null;
  function _dotconfRelayout(orchestrator) {
    if (!orchestrator || typeof orchestrator.render !== 'function') return;
    clearTimeout(_relayoutTimer);
    _relayoutTimer = setTimeout(() => orchestrator.render(), 100);
  }

  function _renderScreenStage(orchestrator) {
    if (!_activeShare || !_screenRecv) { _clearScreenStage(); return; }
    if (_dotconfIsShow(_getCurrentDotConf(orchestrator))) { _clearScreenStage(); _showWake(); return; }   // the show's presentation tile
    var canvas = document.getElementById('canvas-area');
    if (!canvas) return;
    var layout = _activeShare.layout || 'split';

    _restoreCanvas(canvas);
    var rect = canvas.getBoundingClientRect();
    _canvasSaved = {
      width: canvas.style.width, height: canvas.style.height,
      marginTop: canvas.style.marginTop, overflow: canvas.style.overflow
    };

    if (!_stageEl) {
      _stageEl = document.createElement('div');
      _stageEl.id = 'dotconf-screen-stage';
      _stageEl.innerHTML =
        '<div class="dotconf-stage-head" style="display:flex;align-items:center;gap:8px;padding:6px 10px;font-size:12px;font-weight:600;color:#fff;background:rgba(0,0,0,0.55);"></div>' +
        '<video autoplay playsinline style="flex:1;min-height:0;width:100%;object-fit:contain;background:#111;display:block;"></video>';
      document.body.appendChild(_stageEl);
      window.addEventListener('resize', _onStageResize);
      _stageEl._orchestrator = orchestrator;
    }
    var video = _stageEl.querySelector('video');
    if (video.srcObject !== _screenRecv.stream) video.srcObject = _screenRecv.stream; // carries screen audio too
    _stageEl.querySelector('.dotconf-stage-head').textContent =
      '🖥  ' + _dotconfNameOf(orchestrator, _activeShare.participantDisplayID) + ' is sharing';

    var base = 'position:fixed;z-index:900;display:flex;flex-direction:column;background:#111;overflow:hidden;box-sizing:border-box;';
    if (layout === 'full') {
      var stageH = Math.max(120, rect.height - SCREEN_STRIP_H);
      _stageEl.style.cssText = base + 'left:' + rect.left + 'px;top:' + rect.top + 'px;width:' + rect.width + 'px;height:' + stageH + 'px;';
      canvas.style.marginTop = stageH + 'px';
      canvas.style.height    = SCREEN_STRIP_H + 'px';
      canvas.style.overflow  = 'hidden';
    } else if (layout === 'split') {
      _stageEl.style.cssText = base + 'left:' + (rect.left + rect.width / 2) + 'px;top:' + rect.top + 'px;width:' + (rect.width / 2) + 'px;height:' + rect.height + 'px;';
      canvas.style.width    = '50%';
      canvas.style.overflow = 'hidden';
    } else { // float
      var w = Math.min(420, rect.width * 0.4), h = Math.round(w * 9 / 16) + 28;
      var pos = _floatPos || { left: rect.right - w - 24, top: rect.bottom - h - 96 };
      _stageEl.style.cssText = base + 'left:' + pos.left + 'px;top:' + pos.top + 'px;width:' + w + 'px;height:' + h + 'px;' +
        'border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,0.35);resize:both;min-width:200px;min-height:140px;';
      _makeStageDraggable();
    }
    
    if (_stageEl._lastLayout !== layout) { _stageEl._lastLayout = layout; _dotconfRelayout(orchestrator); }
  }

  function _makeStageDraggable() {
    var head = _stageEl.querySelector('.dotconf-stage-head');
    if (head.dataset.drag) return;
    head.dataset.drag = '1';
    head.style.cursor = 'move';
    head.addEventListener('pointerdown', function(e) {
      if (!_activeShare || _activeShare.layout !== 'float') return;
      var startX = e.clientX, startY = e.clientY;
      var r = _stageEl.getBoundingClientRect();
      head.setPointerCapture(e.pointerId);
      function move(ev) {
        var left = Math.max(0, Math.min(window.innerWidth - 80,  r.left + ev.clientX - startX));
        var top  = Math.max(0, Math.min(window.innerHeight - 40, r.top  + ev.clientY - startY));
        _stageEl.style.left = left + 'px';
        _stageEl.style.top  = top + 'px';
        _floatPos = { left: left, top: top };
      }
      function up() { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); }
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up);
    });
  }

  function _onStageResize() {
    clearTimeout(_stageResizeTimer);
    _stageResizeTimer = setTimeout(() => {
      if (_stageEl && _stageEl._orchestrator) _renderScreenStage(_stageEl._orchestrator);
    }, 150);
  }

  function _restoreCanvas(canvas) {
    if (!_canvasSaved || !canvas) return;
    canvas.style.width     = _canvasSaved.width;
    canvas.style.height    = _canvasSaved.height;
    canvas.style.marginTop = _canvasSaved.marginTop;
    canvas.style.overflow  = _canvasSaved.overflow;
    _canvasSaved = null;
  }

  function _clearScreenStage(orchestrator) {
    var hadStage = !!_stageEl;
    var orch = orchestrator || (_stageEl && _stageEl._orchestrator);
    _restoreCanvas(document.getElementById('canvas-area'));
    if (_stageEl) {
      var v = _stageEl.querySelector('video');
      if (v) v.srcObject = null;
      _stageEl.remove();
      _stageEl = null;
      window.removeEventListener('resize', _onStageResize);
    }
    if (hadStage) _dotconfRelayout(orch);
  }
  
  // ── Leave / call end ──────────────────────────────────────────────────────────

  function _dotconfScreenTeardown() {
    if (_rec.state === 'recording' || _rec.state === 'countdown') _recStop(_showOrch, 'leave');
    _recServer = { active: false };
    _presReset(true);
    if (_myScreen) {
      _myScreen.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
      _myScreen = null;
    }
    _removeSharerBanner();
    _activeShare = null;
    _screenRecv = null;
    _screenPullExpect = null;
    _clearScreenStage();
    document.getElementById('dotconf-share-picker')?.remove();
  }

  // ── Toggle handlers ─────────────────────────────────────────────────────────

  var _micMuted  = false;
  var _cameraOff = false;

  function _toggleLocalAudio(orchestrator) {
    if (!_localStream) return;
    _micMuted = !_micMuted;
    _localStream.getAudioTracks().forEach(t => t.enabled = !_micMuted);
    _updateMuteBadge(orchestrator);
    _setButtonState(_micBtnEl, 'mic', _micMuted);
    _dotconfReportMedia(orchestrator);
  }

  function _toggleLocalVideo(orchestrator) {
    if (!_localStream) return;
    if (_dotconfIsProducerPid(orchestrator, _cachedMyId)) return;   // producers have no camera
    _cameraOff = !_cameraOff;
    _localStream.getVideoTracks().forEach(t => t.enabled = !_cameraOff);
    var tile = _cachedMyId ? _getDotElement(_cachedMyId) : null;
    if (tile) {
      tile.style.filter = _cameraOff ? 'grayscale(40%) brightness(0.9)' : '';
    }
    _setButtonState(_cameraBtnEl, 'camera', _cameraOff);
    _dotconfReportMedia(orchestrator);
  }

  function _setButtonState(btnEl, kind, isOff) {
    if (!btnEl) return;
    btnEl.innerHTML = _controlIconSvg(kind, isOff);
    btnEl.style.background = isOff ? '#e03131' : 'rgba(255,255,255,0.15)';
  }

  function _confirmAndLeave(orchestrator) {
    if (document.getElementById('dotconf-leave-confirm-overlay')) return; // already open

    var overlay = document.createElement('div');
    overlay.id = 'dotconf-leave-confirm-overlay';
    overlay.style.cssText = `
      position: fixed; inset: 0;
      background: rgba(0,0,0,0.5);
      display: flex; align-items: center; justify-content: center;
      z-index: 2000;
    `;

    var dialog = document.createElement('div');
    dialog.style.cssText = `
      background: #fff;
      border-radius: 12px;
      padding: 24px;
      width: 280px;
      text-align: center;
      box-shadow: 0 8px 24px rgba(0,0,0,0.25);
    `;

    var title = document.createElement('div');
    title.textContent = 'Leave the call?';
    title.style.cssText = `
      font-size: 16px; font-weight: 600;
      margin-bottom: 20px;
      color: #1a1a1a;
    `;

    var btnRow = document.createElement('div');
    btnRow.style.cssText = `display: flex; gap: 10px; justify-content: center;`;

    var cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText = `
      flex: 1; padding: 10px 0;
      border-radius: 8px; border: 1px solid #ddd;
      background: #fff; color: #333;
      cursor: pointer; font-size: 14px;
    `;
    cancelBtn.addEventListener('click', () => overlay.remove());

    var leaveBtn = document.createElement('button');
    leaveBtn.textContent = 'Leave';
    leaveBtn.style.cssText = `
      flex: 1; padding: 10px 0;
      border-radius: 8px; border: none;
      background: #e03131; color: #fff;
      cursor: pointer; font-size: 14px; font-weight: 600;
    `;
    leaveBtn.addEventListener('click', () => {
      overlay.remove();
      _leaveDotConf(orchestrator);
    });

    dialog.appendChild(title);

    if (_dotconfCanRun(orchestrator)) {
      title.textContent = 'Leave or end the call?';
      title.style.marginBottom = '8px';

      var sub = document.createElement('div');
      sub.textContent = 'Others can keep talking without you, or you can end the call for everyone.';
      sub.style.cssText = 'font-size:13px;color:#636e72;margin-bottom:18px;line-height:1.4;';
      dialog.appendChild(sub);

      var endBtn = document.createElement('button');
      endBtn.textContent = 'End for everyone';
      endBtn.style.cssText = leaveBtn.style.cssText;   // copy the red style before Leave is restyled
      endBtn.addEventListener('click', () => { overlay.remove(); _dotconfEndCall(orchestrator); });

      leaveBtn.textContent = 'Just leave';
      leaveBtn.style.background = '#495057';

      btnRow.style.flexDirection = 'column';
      [endBtn, leaveBtn, cancelBtn].forEach(b => {
        b.style.flex = 'none';
        b.style.width = '100%';
        btnRow.appendChild(b);
      });
    } else {
      btnRow.appendChild(cancelBtn);
      btnRow.appendChild(leaveBtn);
    }

    dialog.appendChild(btnRow);
    
    overlay.appendChild(dialog);

    // Dismiss on backdrop click, same as Cancel
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.remove();
    });

    document.body.appendChild(overlay);
  }
  
  // ── End call / auto-end ─────────────────────────────────────────────────────

  var _dotconfEndingByMe = false;
  var _autoEndTicker     = null;

  async function _dotconfEndCall(orchestrator) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    _dotconfEndingByMe = true;
    try {
      await _cfApi('POST /' + conf.displayID + '/end?tenantId=' + _getTenantId(orchestrator), {});
      conf.status = 'ended';
      conf.autoEndAt = 0;
      if (orchestrator._dotconfCallLive) await _leaveDotConf(orchestrator);
      if (typeof orchestrator.showNotification === 'function') orchestrator.showNotification('Call ended for everyone.');
      _dotconfRenderAutoEnd(orchestrator);
      if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
    } catch (e) {
      _dotconfEndingByMe = false;
      console.error('[dotconf] end call failed:', e);
      _showError('Could not end the call — please try again.');
    }
  }

  function _dotconfConfirmEndCall(orchestrator) {
    if (document.getElementById('dotconf-end-confirm-overlay')) return;

    var conf   = _getCurrentDotConf(orchestrator);
    var myId   = _getMyDotConfParticipantDisplayID(orchestrator);
    var others = (conf?.participants || []).filter(p =>
      p.displayID !== myId && ['joining', 'live', 'audio_only', 'listening'].includes(p.presenceState)
    ).length;

    var overlay = document.createElement('div');
    overlay.id = 'dotconf-end-confirm-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:2000;padding:16px;';

    var dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.style.cssText = 'background:#fff;border-radius:12px;padding:24px;width:100%;max-width:300px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,0.25);';

    var title = document.createElement('div');
    title.textContent = 'End the call for everyone?';
    title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:8px;color:#1a1a1a;';

    var sub = document.createElement('div');
    sub.textContent = others
      ? others + (others === 1 ? ' participant' : ' participants') + ' will be disconnected.'
      : 'Nobody else is in the call.';
    sub.style.cssText = 'font-size:13px;color:#636e72;margin-bottom:20px;';

    var btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:10px;';

    var close = () => overlay.remove();

    var cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    cancelBtn.style.cssText = 'flex:1;padding:10px 0;border-radius:8px;border:1px solid #ddd;background:#fff;color:#333;cursor:pointer;font-size:14px;';
    cancelBtn.onclick = close;

    var endBtn = document.createElement('button');
    endBtn.textContent = 'End call';
    endBtn.style.cssText = 'flex:1;padding:10px 0;border-radius:8px;border:none;background:#e03131;color:#fff;cursor:pointer;font-size:14px;font-weight:600;';
    endBtn.onclick = () => { close(); _dotconfEndCall(orchestrator); };

    btnRow.append(cancelBtn, endBtn);
    dialog.append(title, sub, btnRow);
    overlay.appendChild(dialog);
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
  }

  // Floating "No one in the call — ending in 1:45" pill, for people viewing the page.
  function _dotconfRenderAutoEnd(orchestrator) {
    var conf = _getCurrentDotConf(orchestrator);
    var at   = conf && conf.status === 'live' ? (conf.autoEndAt || 0) : 0;
    var pill = document.getElementById('dotconf-autoend-pill');

    if (!at) {
      clearInterval(_autoEndTicker);
      _autoEndTicker = null;
      pill?.remove();
      return;
    }

    if (!pill) {
      pill = document.createElement('div');
      pill.id = 'dotconf-autoend-pill';
      pill.setAttribute('role', 'status');
      pill.style.cssText = 'position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:1600;display:flex;align-items:center;gap:10px;padding:8px 10px 8px 14px;background:#2d3436;color:#fff;border-radius:20px;font-size:13px;box-shadow:0 4px 16px rgba(0,0,0,0.25);max-width:calc(100vw - 32px);';

      var text = document.createElement('span');
      text.id = 'dotconf-autoend-text';
      pill.appendChild(text);

      var pillBtnCss = 'border:none;border-radius:14px;padding:5px 12px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;';

      if (!orchestrator._dotconfCallLive) {
        var join = document.createElement('button');
        join.textContent = 'Join';
        join.style.cssText = pillBtnCss + 'background:#00b894;color:#fff;';
        join.onclick = () => _startDotConfPreview(orchestrator);
        pill.appendChild(join);
      }
      if (_dotconfCanRun(orchestrator)) {
        var endNow = document.createElement('button');
        endNow.textContent = 'End now';
        endNow.style.cssText = pillBtnCss + 'background:#fff;color:#2d3436;';
        endNow.onclick = () => _dotconfEndCall(orchestrator);
        pill.appendChild(endNow);
      }
      document.body.appendChild(pill);
    }

    var textEl = pill.querySelector('#dotconf-autoend-text');
    function tick() {
      var ms = at - Date.now();
      if (ms <= 0) { textEl.textContent = 'No one in the call — ending…'; return; }
      var s = Math.ceil(ms / 1000);
      textEl.textContent = 'No one in the call — ending in ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }
    tick();
    clearInterval(_autoEndTicker);
    _autoEndTicker = setInterval(tick, 1000);
  }

  function _updateMuteBadge(orchestrator) {
    var tile = _cachedMyId ? _getDotElement(_cachedMyId) : null;
    if (!tile) return;

    var badge = tile.querySelector('.dotconf-mute-badge');
    if (_micMuted) {
      if (!badge) {
        badge = document.createElement('div');
        badge.className = 'dotconf-mute-badge';
        badge.style.cssText = `
          position: absolute; top: 8px; right: 8px;
          width: 24px; height: 24px;
          border-radius: 50%;
          background: rgba(224,49,49,0.9);
          display: flex; align-items: center; justify-content: center;
          z-index: 12;
        `;
        badge.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="#fff"><path d="M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23c.56-.98.9-2.09.9-3.28zm-4.02.17c0-.06.02-.11.02-.17V5c0-1.66-1.34-3-3-3S9 3.34 9 5v.18l5.98 5.99zM4.27 3L3 4.27l6.01 6.01V11c0 1.66 1.33 3 2.99 3 .22 0 .44-.03.65-.08l1.66 1.66c-.71.33-1.5.52-2.31.52-2.76 0-5.3-2.1-5.3-5.1H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.54-.9L19.73 21 21 19.73 4.27 3z"/></svg>';
        tile.appendChild(badge);
      }
    } else {
      badge?.remove();
    }
  }
  
  var _previewAnalyser    = null;
  var _previewLevelRaf    = null;
  var _previewSilentGain  = null;

  function _renderDotConfPreview(orchestrator, stream, name, onConfirm) {
      document.getElementById('dotconf-preview-widget')?.remove();

      var wrapper = document.createElement('div');
      wrapper.id = 'dotconf-preview-widget';
      wrapper.style.cssText = `
        position: fixed;
        bottom: ${SELF_VIEW_MARGIN}px;
        right:  ${SELF_VIEW_MARGIN}px;
        width: ${SELF_VIEW_EXPANDED_W}px;
        z-index: 1500;
        border-radius: 12px;
        overflow: hidden;
        box-shadow: 0 4px 24px rgba(0,0,0,0.4);
        background: #2d3436;
      `;

      var videoWrap = document.createElement('div');
      videoWrap.style.cssText = `
        position: relative;
        width: 100%;
        aspect-ratio: 16 / 9;
      `;

      var video = document.createElement('video');
      video.autoplay    = true;
      video.playsInline = true;
      video.muted       = true;
      video.srcObject   = stream;
      video.style.cssText = `
        width: 100%; height: 100%;
        object-fit: cover;
        display: block;
        transform: scaleX(-1);
      `;

      var barsContainer = document.createElement('div');
      barsContainer.style.cssText = `
        position: absolute; bottom: 10px; left: 0; right: 0;
        display: flex; justify-content: center; align-items: flex-end;
        gap: 4px; height: 24px; pointer-events: none;
      `;
      var BAR_COUNT = 4;
      var bars = [];
      for (var bi = 0; bi < BAR_COUNT; bi++) {
        var bar = document.createElement('div');
        bar.style.cssText = `
          width: 4px; height: 4px; min-height: 4px;
          background: rgba(255,255,255,0.9);
          border-radius: 2px;
          transition: height 0.05s linear;
        `;
        bars.push(bar);
        barsContainer.appendChild(bar);
      }

      var hint = document.createElement('div');
      hint.textContent = 'Say something';
      hint.style.cssText = `
          position: absolute; top: 6px; left: 0; right: 0;
          text-align: center;
          color: #fff; font-size: 13px; font-weight: 600;
          text-shadow: 0 1px 4px rgba(0,0,0,0.8);
      `;

      if (stream && stream._dotconfMicOnly) {
        // A producer sends only a black placeholder track — showing it reads as a broken camera.
        videoWrap.style.background = 'linear-gradient(160deg,#2d3436,#1e272e)';
        var note = document.createElement('div');
        note.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;' +
          'justify-content:center;gap:4px;color:#fff;text-align:center;padding:0 14px 26px;';
        note.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/>' +
            '<path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="17" x2="12" y2="22"/></svg>' +
          '<div style="font-size:13px;font-weight:600;">Producer — mic only</div>' +
          '<div style="font-size:11.5px;opacity:.75;line-height:1.35;">Your camera isn\'t used — you join with your microphone only.</div>';
        videoWrap.appendChild(note);
        hint.style.display = 'none';
        barsContainer.style.bottom = '6px';
      } else {
        videoWrap.appendChild(video);
      }
      videoWrap.appendChild(barsContainer);
      videoWrap.appendChild(hint);
      
      var closeBtn = document.createElement('button');
      closeBtn.textContent = '✕';
      closeBtn.setAttribute('aria-label', 'Cancel');
      closeBtn.style.cssText = `
        position: absolute; top: 6px; right: 8px;
        width: 24px; height: 24px;
        border: none; border-radius: 50%;
        background: rgba(0,0,0,0.4);
        color: #fff; font-size: 14px; line-height: 1;
        cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        z-index: 13;
      `;
      closeBtn.addEventListener('click', () => {
          _stopPreviewAudioMeter();
          _stopPreviewRefreshTimer();
          _teardownPreparedConnection();
          _stopAllMedia();
          wrapper.remove();
      });
      videoWrap.appendChild(closeBtn);

      var ctaBtn = document.createElement('button');
      var _ctaConf = _getCurrentDotConf(orchestrator);
      ctaBtn.textContent = 'Looks good, take me to the ' + (_ctaConf && _dotconfIsShow(_ctaConf) ? 'show' : 'call');
      ctaBtn.style.cssText = `
        display: block;
        width: 100%;
        padding: 10px 0;
        border: none;
        background: #4c6ef5;
        color: #fff; font-size: 13px; font-weight: 600;
        cursor: pointer;
      `;
      ctaBtn.addEventListener('click', () => {
          _pendingSnap = _dotconfCaptureFrame(video);
          _stopPreviewAudioMeter();
          _stopPreviewRefreshTimer();
          ctaBtn.textContent = 'Connecting…';
          ctaBtn.disabled = true;
          ctaBtn.style.opacity = '0.7';
          onConfirm();
      });

      wrapper.appendChild(videoWrap);
      wrapper.appendChild(ctaBtn);
      document.body.appendChild(wrapper);

      _startPreviewAudioMeter(stream, bars, hint);
  }

  // Preview meter on the call's own scale: bars show how far above YOUR
  // background you are, using the same detector the call uses — so a dryer or
  // a fan stays dark, and the third bar is exactly the "start speaking" level.
  // The history it builds is handed to the call on join, so the background is
  // already known the moment you're in.
  var PREVIEW_ID       = '__preview';
  var PREVIEW_NOISY_DB = -46;   // background louder than this → "Noisy background" hint
  // Three phases, so people see the filtering happen instead of a meter that
  // just seems quiet:  1. raw level while the room is learned,
  //                    2. bars ease down to the filtered level,
  //                    3. filtered meter.
  var PREVIEW_RAW_MS    = 2500;
  var PREVIEW_FILTER_MS = 900;
  var PREVIEW_RAW_STEPS = [-52, -44, -36, -28]; // raw meter: absolute dB per bar

  function _startPreviewAudioMeter(stream, bars, hintEl) {
      var audioTrack = stream.getAudioTracks()[0];
      if (!audioTrack) return;

      if (!_audioCtx || _audioCtx.state === 'closed') {
        _audioCtx = new AudioContext();
      }
      if (_audioCtx.state === 'suspended') {
        _audioCtx.resume().catch(function(e) {
          console.warn('[dotconf] AudioContext resume failed:', e);
        });
      }

      var source   = _audioCtx.createMediaStreamSource(new MediaStream([audioTrack]));
      var analyser = _audioCtx.createAnalyser();
      analyser.fftSize = 2048;          // ~43 ms of samples per reading
      source.connect(analyser);

      // Analyser must have a path to destination or some browsers never
      // actually pull audio through it — route through a silent gain node
      // so we don't hear ourselves, but the graph still processes.
      var silentGain = _audioCtx.createGain();
      silentGain.gain.value = 0;
      analyser.connect(silentGain);
      silentGain.connect(_audioCtx.destination);

      _previewAnalyser = analyser;
      _previewSilentGain = silentGain; // stash so _stopPreviewAudioMeter can disconnect it

      delete _levelHist[PREVIEW_ID];
      delete _noiseFloorDb[PREVIEW_ID];

      var samples   = new Float32Array(analyser.fftSize);
      var STEPS_DB  = [6, 12, SPEECH_START_DB, SPEECH_START_DB + 7]; // bar thresholds, dB above background
      var HEIGHTS   = [8, 13, 18, 24];
      var peakWin   = 0;       // loudest reading in the current 200 ms window
      var lastStep  = 0;
      var shownDb   = 0;       // what the bars display; falls back gently
      var inSpeech  = false;
      var hintDefault = hintEl ? hintEl.textContent : '';
      var hintNow     = hintDefault;
      var t0          = 0;
      var phase       = 0;
      var shownRaw    = -90;
      var barColour   = bars[0] ? bars[0].style.background : '';
      var barMotion   = bars[0] ? bars[0].style.transition : '';

      function enterPhase(n) {
        phase = n;
        bars.forEach(function(bar) {
          if (n === 1) bar.style.background = 'rgba(255,255,255,0.5)';             // raw: dimmer
          if (n === 2) { bar.style.background = barColour;
                         bar.style.transition = 'height 0.45s ease, opacity 0.45s ease'; }
          if (n === 3) bar.style.transition = barMotion;
        });
      }

      function setHint(text) {
        if (!hintEl || text === hintNow) return;
        hintNow = text;
        hintEl.textContent = text;
      }

      function tick(ts) {
        analyser.getFloatTimeDomainData(samples);
        var peak = 0;
        for (var i = 0; i < samples.length; i++) {
          var v = Math.abs(samples[i]);
          if (v > peak) peak = v;
        }
        if (!audioTrack.enabled || audioTrack.muted) peak = 0;
        if (peak > peakWin) peakWin = peak;

        // Feed the detector at the call's rate (one reading per 200 ms).
        if (!lastStep || ts - lastStep >= 200) {
          lastStep = ts;
          _updateNoiseFloor(PREVIEW_ID, peakWin);
          inSpeech = _isSpeechLevel(PREVIEW_ID, peakWin, inSpeech);
          peakWin = 0;
        }

        if (!t0) { t0 = ts; enterPhase(1); }
        var elapsed = ts - t0;
        if (phase === 1 && elapsed >= PREVIEW_RAW_MS)                     enterPhase(2);
        if (phase === 2 && elapsed >= PREVIEW_RAW_MS + PREVIEW_FILTER_MS) enterPhase(3);

        var floor = _noiseFloorDb[PREVIEW_ID];
        var above = Math.max(0, _levelDb(peak) - (floor === undefined ? -50 : floor));
        if (peak < SPEECH_MIN_LEVEL) above = Math.min(above, STEPS_DB[1] - 0.1); // never past bar 2 when faint
        shownDb = above > shownDb ? above : Math.max(above, shownDb - 0.6);      // rise fast, fall gently
        var raw = _levelDb(peak);
        shownRaw = raw > shownRaw ? raw : Math.max(raw, shownRaw - 0.6);

        for (var b = 0; b < bars.length; b++) {
          var k   = Math.min(b, STEPS_DB.length - 1);
          var lit = phase === 1 ? shownRaw >= PREVIEW_RAW_STEPS[k] : shownDb >= STEPS_DB[k];
          bars[b].style.height  = (lit ? HEIGHTS[Math.min(b, HEIGHTS.length - 1)] : 4) + 'px';
          bars[b].style.opacity = lit ? '1' : '0.35';
        }

        if (phase === 1)                                            setHint('Hearing your room…');
        else if (phase === 2)                                       setHint('Filtering out background…');
        else if (shownDb >= STEPS_DB[2])                            setHint('We can hear you');
        else if (floor !== undefined && floor > PREVIEW_NOISY_DB &&
                 (_levelHist[PREVIEW_ID] || []).length >= 10)       setHint('Noisy background');
        else                                                        setHint(hintDefault);

        _previewLevelRaf = requestAnimationFrame(tick);
      }
      _previewLevelRaf = requestAnimationFrame(tick);
  }

  function _stopPreviewAudioMeter() {
      if (_previewLevelRaf) { cancelAnimationFrame(_previewLevelRaf); _previewLevelRaf = null; }
      // Hand the background learned during preview to the call, so speech
      // detection doesn't start from the "quiet room" guess.
      if (_cachedMyId && _levelHist[PREVIEW_ID] && !_levelHist[_cachedMyId]) {
        _levelHist[_cachedMyId]   = _levelHist[PREVIEW_ID].slice();
        _noiseFloorDb[_cachedMyId] = _noiseFloorDb[PREVIEW_ID];
      }
      if (_previewSilentGain) { _previewSilentGain.disconnect(); _previewSilentGain = null; }
      _previewAnalyser = null;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Active-speaker detection — Phase 3 skeleton
  // ─────────────────────────────────────────────────────────────────────────────

  function _attachAudioAnalyser(trackId, mediaStreamTrack) {
    if (!_audioCtx) _audioCtx = new AudioContext();
    if (_audioCtx.state === 'suspended') _audioCtx.resume().catch(() => {}); // a suspended context reads silence
    var stream   = new MediaStream([mediaStreamTrack]);
    var source   = _audioCtx.createMediaStreamSource(stream);
    var analyser = _audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    _tracks[trackId] = { ..._tracks[trackId], analyser, audioLevel: 0 };
  }

  function _updateAudioLevels() {
    // Called on a 100ms interval while in-call.
    // Reads RMS from each analyser, applies EMA smoothing.
    var EMA_ALPHA = 0.3;
    var buf = new Uint8Array(64);
    Object.entries(_tracks).forEach(([id, t]) => {
      if (!t.analyser) return;
      t.analyser.getByteTimeDomainData(buf);
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) {
        var v = (buf[i] - 128) / 128;
        sumSq += v * v;
      }
      var rms = Math.sqrt(sumSq / buf.length);
      t.audioLevel = EMA_ALPHA * rms + (1 - EMA_ALPHA) * (t.audioLevel || 0);
    });
    // Phase 3: _evaluateVideoSlots()
  }

  function _evaluateVideoSlots(orchestrator) {
    // Phase 3: apply hysteresis, compare current slots vs desired,
    // call _promoteToVideoSlot / _demoteFromVideoSlot as needed.
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    var n      = Object.keys(_roster).length;
    var target = VIDEO_SLOTS_BY_N(n);
    // ... Phase 3 implementation
    void target;
  }

  async function _promoteToVideoSlot(orchestrator, participantDisplayID) {
    // Phase 3: POST /conf/{id}/tracks/pull for that participant's videoTrackId
    // Then trigger dot→rect morph on the canvas
    console.log("[dotconf] promote", participantDisplayID, "— Phase 3");
  }

  async function _demoteFromVideoSlot(orchestrator, participantDisplayID) {
    // Phase 3: PUT /conf/{id}/tracks/close for that participant's videoTrackId
    // CLOSE, do not hide — hiding still bills egress
    // Then trigger rect→dot morph on the canvas
    console.log("[dotconf] demote", participantDisplayID, "— Phase 3");
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Recording — Phase 4 skeleton
  // ─────────────────────────────────────────────────────────────────────────────

  async function _startRecording(orchestrator) {
    // Phase 4:
    // 1. Broadcast consent request over SSE
    // 2. Wait for all live participants to consent
    // 3. canvas.captureStream(24) + WebAudio mix → MediaRecorder
    // 4. Write chunks to IndexedDB, not a JS array
    console.log("[dotconf] _startRecording — Phase 4");
  }

  function _stopRecording() {
    if (_mediaRecorder && _mediaRecorder.state !== "inactive") {
      _mediaRecorder.stop();
    }
  }

  function _showConsentBanner(orchestrator) {
    // Phase 4: show a persistent banner + red ring on all dots
    console.log("[dotconf] consent banner — Phase 4");
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // UI helpers
  // ─────────────────────────────────────────────────────────────────────────────

  // Shown to the person through the platform's notification toast (until this,
  // errors only went to the console and nobody saw them).
  function _showError(msg) {
    console.error("[dotconf]", msg);
    var app = window.app;
    if (app && typeof app.showNotification === 'function') {
      try { app.showNotification('⚠️ ' + msg, 'error'); } catch (_) {}
    }
  }

  function _showNotice(msg) {
    console.info("[dotconf]", msg);
    var app = window.app;
    if (app && typeof app.showNotification === 'function') {
      try { app.showNotification(msg); } catch (_) {}
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Utility
  // ─────────────────────────────────────────────────────────────────────────────

  function _getTenantId(orchestrator) {
      // tenantId is currentPath[0].id — the host's real (un-hashed) UUID,
      // which is what the server's NewAuthUtils.isRealUuid() check requires.
      return orchestrator.currentPath?.[0]?.id || null;
    }
    
  function _getCurrentDotConf(orchestrator) {
      var path  = orchestrator.currentPath;
      var items = orchestrator.data && orchestrator.data.items;
      if (!path || path.length < 2 || !items || !items.length) return null;

      var firstItem = items[0];
      if (!firstItem) return null;

      var conf = null;

      // Case 1: fetched at conference level — items[0] IS the conference
      if (firstItem.entityType === 'conference') {
          conf = firstItem;
      } else {
          // Case 2: fetched at host level — conferences nested under host
          var conferences = firstItem.dotconfs || [];
          conf = conferences.find(function(c) {
              return c.displayID === path[1].displayID || c.ID === path[1].id;
          }) || null;
      }

      // Normalise missing presenceState — field not written at creation time
      // since writePermission:system means addItem skips it entirely
      if (conf && conf.participants) {
          conf.participants.forEach(function(p) {
              if (!p.presenceState) p.presenceState = 'invited';
          });
      }

      return conf;
  }

  function _dotconfMetaOnly(confItem) {
    // Strip participants[] before any dotconf metadata save.
    // Mirrors poll's _pollMetaOnly() — prevents duplicate-children bug (Poll §14).
    var copy = Object.assign({}, confItem);
    delete copy.participants;
    return copy;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Viewed state — participant loads the dotconf URL
  // ─────────────────────────────────────────────────────────────────────────────

  function _markDotConfViewed(orchestrator) {
    // Called when a non-owner lands at dotconf depth.
    // Identity model: device UUID (localStorage) hashed = participant displayID,
    // which is embedded in the invite URL as currentPath[2].
    // email/phone are contact attributes only — not used for identification.
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;

    // The participant displayID comes from the URL path segment (currentPath[2])
    // set when the invitee clicks their personalised invite link.
    var path = orchestrator.currentPath;
    var participantDisplayID = path[2]?.displayID;
    if (!participantDisplayID) return;

    var p = (conf.participants || []).find(
      p => p.displayID === participantDisplayID
    );
    if (!p || ![PRESENCE_STATE.ADDED, PRESENCE_STATE.INVITED].includes(p.presenceState || PRESENCE_STATE.ADDED)) return;

    // Persist their UUID → displayID mapping so they are recognised on return visits
    _saveDotConfContext(orchestrator, participantDisplayID);

    // Phase 1: saveEntityData with presenceState=viewed, viewedAt=Date.now()
    console.log("[dotconf] _markDotConfViewed — save presenceState=viewed for", p.displayID);
  }

  function _saveDotConfContext(orchestrator, participantDisplayID) {
    // Scope the saved context per dotconf so a person invited to multiple
    // dotconfs has independent entries — key: dotconf_participant_{confDisplayID}
    // Same pattern as Poll's saveContextIfApplicable / isOwnerAccess.
    var confDisplayID = orchestrator.currentPath[1]?.displayID;
    if (!confDisplayID) return;
    try {
      var key = `dotconf_participant_${confDisplayID}`;
      var contexts = JSON.parse(localStorage.getItem("savedContexts") || "{}");
      contexts[key] = participantDisplayID;
      localStorage.setItem("savedContexts", JSON.stringify(contexts));
    } catch (e) {
      // localStorage unavailable — session only, acceptable
    }
  }

  function _getMyDotConfParticipantDisplayID(orchestrator) {
      // Host: own participant row's displayID always equals path[0]'s tenant-level
      // displayID — forced at creation time, see §11.5. Host never goes through
      // the identify-UI flow, so the localStorage-based lookups below don't apply.
      if (_dotconfIsOwner(orchestrator)) {
          return orchestrator.currentPath[0]?.displayID || null;
      }
      // Joined through a host / producer link for this show
      var crewPid = _dotconfMyCrewPid(orchestrator);
      if (crewPid) return crewPid;

      // Returns the participant displayID for the current device, in priority order:
      // 1. currentPath[2] — the participantHash from the invite URL (freshest)
      // 2. savedContexts[dotconf_participant_{confDisplayID}] — recognised return visit
      // 3. null — device not identified for this dotconf
      var path = orchestrator.currentPath;
      if (path[2]?.displayID) return path[2].displayID;
      var confDisplayID = path[1]?.displayID;
      if (!confDisplayID) return null;
      try {
        var key = `dotconf_participant_${confDisplayID}`;
        var contexts = JSON.parse(localStorage.getItem("savedContexts") || "{}");
        return contexts[key] || null;
      } catch (e) {
        return null;
      }
  }



  function _hookParticipantEmail(orchestrator) {
    var addBtn = document.querySelector('.orb-add-btn');
    if (!addBtn || addBtn.dataset.dotconfEmailHooked) return;
    addBtn.dataset.dotconfEmailHooked = 'true';

    addBtn.addEventListener('click', () => {
      setTimeout(() => {
        var form = document.getElementById('add-form');
        if (!form || form.dataset.dotconfHooked) return;
        form.dataset.dotconfHooked = 'true';

        var origSubmit = form.onsubmit;
        form.onsubmit = async function(e) {
          if (origSubmit) await origSubmit.call(this, e);
         // await _sendParticipantInviteEmail(orchestrator);
        };
      }, 150);
    });
  }

  async function _sendParticipantInviteEmail(orchestrator) {
    try {
      var conf = _getCurrentDotConf(orchestrator);
      if (!conf?.participants || conf.participants.length === 0) return;

      var newest = [...conf.participants]
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0];

      if (!newest?.contactemail) return;

      var confUrl = _dotconfGuestUrl(orchestrator);
      var parentName = orchestrator.currentPath[0]?.shortName
        || orchestrator.currentPath[0]?.displayID
        || 'Conference host';

      await orchestrator.sendSubtenantNotificationEmail(newest, parentName, confUrl);
      console.log('[dotconf] invite email sent to', newest.contactemail);
    } catch (err) {
      console.error('[dotconf] invite email failed:', err.message || err);
    }
  }
  
  function _getDotConfContacts(orchestrator) {
    // Read from the host entity already in data.items[0]
    var host = orchestrator.data?.items?.[0];
    if (!host) return [];
    try {
      var raw = host.contacts;
      if (!raw) return [];
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (e) {
      console.warn("[dotconf] contacts parse error", e);
      return [];
    }
  }

  function _findDotConfContactByEmailOrPhone(contacts, email, phone) {
    if (email) {
      var found = contacts.find(c => c.email &&
        c.email.toLowerCase() === email.toLowerCase());
      if (found) return found;
    }
    if (phone) {
      var normalised = phone.replace(/\D/g, '');
      var found = contacts.find(c => c.phone &&
        c.phone.replace(/\D/g, '') === normalised);
      if (found) return found;
    }
    return null;
  }

  async function _upsertDotConfContact(orchestrator, { name, email, phone }) {
    // Add or update a contact in host.contacts.
    // Called when the host adds a participant to a dotconf —
    // we silently keep the contact list up to date.
    if (!name) { console.warn("[dotconf] upsertContact: name required"); return; }
    if (!email && !phone) { console.warn("[dotconf] upsertContact: email or phone required"); return; }

    var contacts = _getDotConfContacts(orchestrator);
    var existing = _findDotConfContactByEmailOrPhone(contacts, email, phone);

    if (existing) {
      // Update name if it changed — email/phone are the stable identity
      if (existing.name !== name) {
        existing.name = name;
        await _saveDotConfContacts(orchestrator, contacts);
      }
      // else: no change, skip the write
      return existing;
    }

    // New contact
    var contact = {
      id:    _uuidv4(),
      name,
      email: email  || "",
      phone: phone  || ""
    };
    contacts.push(contact);
    await _saveDotConfContacts(orchestrator, contacts);
    return contact;
  }

  async function _removeDotConfContact(orchestrator, contactId) {
    var contacts = _getDotConfContacts(orchestrator).filter(c => c.id !== contactId);
    await _saveDotConfContacts(orchestrator, contacts);
  }

  async function _saveDotConfContacts(orchestrator, contacts) {
    // Write host.contacts back via saveEntityData.
    // Uses _dotconfMetaOnly pattern — strip children before save.
    var host = orchestrator.data?.items?.[0];
    if (!host) return;
    var payload = Object.assign({}, host, {
      contacts: JSON.stringify(contacts)
    });
    // Remove any nested dotconf arrays before saving host
    delete payload.dotconfs;
    // Phase 1: call orchestrator's saveEntityData for the host entity
    // Adjust to match your platform's save method signature
    if (typeof orchestrator.saveEntityData === 'function') {
      await orchestrator.saveEntityData('host', payload);
    } else {
      console.warn("[dotconf] _saveDotConfContacts: no saveEntityData found on orchestrator");
    }
  }

  function _dotconfContactsAsParticipantDefaults(contacts) {
    // Convert contacts array to the shape expected by the Add Participant form.
    // Used to pre-populate the form when host picks from their contact list.
    return contacts.map(c => ({
      name:         c.name,
      contactemail: c.email || "",
      contactphone: c.phone || ""
    }));
  }

  // ─── expose contact helpers in install ───────────────────────────────────────
  // Add these lines to the install() function's Object.assign block:
  //
  //   dotconfGetContacts:               (o) => _getDotConfContacts(o || orchestrator),
  //   dotconfUpsertContact:             (o, contact) => _upsertDotConfContact(o || orchestrator, contact),
  //   dotconfRemoveContact:             (o, id) => _removeDotConfContact(o || orchestrator, id),
  //   dotconfContactsAsParticipantDefaults: (o) => _dotconfContactsAsParticipantDefaults(_getDotConfContacts(o || orchestrator)),
  //
  // ─────────────────────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────────────────────
  // Participant identification — name-matching UI for non-owners
  //
  // Flow:
  //   1. Non-owner lands at dotconf depth
  //   2. _isDotConfIdentified() checks localStorage — if known, skip to markViewed
  //   3. If not known, show _renderDotConfIdentifyUI()
  //   4. As they type, _matchDotConfParticipants() searches the loaded participant list
  //   5. On match selection, _saveDotConfContext() + markViewed()
  //   6. On no match, _renderDotConfKnockUI() — message the organiser
  // ─────────────────────────────────────────────────────────────────────────────

  function _isDotConfIdentified(orchestrator) {
        if (typeof _getMyDotConfParticipantDisplayID !== 'function') return false;
    return !!_getMyDotConfParticipantDisplayID(orchestrator);
  }

  // ── Fuzzy name matching ────────────────────────────────────────────────────

  function _dotconfNormalise(str) {
    return (str || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "") // strip diacritics — María → maria
      .trim();
  }

  function _dotconfEditDistance(a, b) {
    // Standard Levenshtein — used for fuzzy catch (typos, short name variants)
    var m = a.length, n = b.length;
    var dp = Array.from({ length: m + 1 }, (_, i) =>
      Array.from({ length: n + 1 }, (_, j) => i === 0 ? j : j === 0 ? i : 0)
    );
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] = a[i-1] === b[j-1]
          ? dp[i-1][j-1]
          : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
      }
    }
    return dp[m][n];
  }

  function _matchDotConfParticipants(orchestrator, query) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !conf.participants) return [];

    var q = _dotconfNormalise(query);
    if (q.length < 2) return [];

    // Anyone not in the call right now. "added" counts: a person added without an
    // email or mobile never becomes "invited" — the host sends them the link by hand.
    var candidates = conf.participants.filter(p =>
      [PRESENCE_STATE.ADDED, PRESENCE_STATE.INVITED, PRESENCE_STATE.VIEWED, PRESENCE_STATE.LEFT]
        .includes(p.presenceState || PRESENCE_STATE.ADDED)
    );

    return candidates
      .map(p => {
        var name = _dotconfNormalise(p.name);
        if (name === q)                  return { p, score: 4 }; // exact
        if (name.startsWith(q))          return { p, score: 3 }; // prefix
        if (q.length >= 3 && name.includes(q)) return { p, score: 2 }; // substring
        // Fuzzy: only kick in for query ≥ 3 chars to avoid false positives on short input
        if (q.length >= 3 && _dotconfEditDistance(name, q) <= Math.floor(q.length / 3))
                                         return { p, score: 1 }; // typo tolerance
        return null;
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score)
      .map(x => x.p);
  }

  // ── Identify UI — rendered over the canvas when participant is unknown ──────

  // ── Open conferences: guests add themselves ─────────────────────────────────
  // While the host hasn't added anyone (every row is the host or a guest who
  // added themselves), a visitor enters name + title and joins. As soon as the
  // host adds someone with +, the conference uses the invite list instead.
  // The server re-checks this rule; the browser only decides which form to show.

  // The host's explicit choice ("access": open / list) wins; conferences that never
  // set it keep the old rule (open until the host adds someone).
  function _dotconfIsOpenConference(conf) {
    if (conf && conf.access === 'open') return true;
    if (conf && conf.access === 'list') return false;
    var ps = (conf && conf.participants) || [];
    return ps.every(p => p.isHost || p.selfAdded);
  }

  function _renderDotConfOpenJoinUI(orchestrator, canvas, conf) {
    var overlay = document.createElement('div');
    overlay.id = 'dotconf-identify-overlay';
    overlay.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;' +
      'background:rgba(0,0,0,0.55);backdrop-filter:blur(4px);z-index:500;gap:12px;padding:32px;';
    var inputCss = 'width:280px;box-sizing:border-box;padding:12px 16px;border-radius:24px;border:2px solid #636e72;' +
      'background:#2d3436;color:#fff;font-size:16px;outline:none;text-align:center;';
    overlay.innerHTML =
      '<div style="color:#fff;font-size:22px;font-weight:700;text-align:center;">Join<br><span class="cn" style="color:#00b894;"></span></div>' +
      '<div style="color:#b2bec3;font-size:15px;text-align:center;">Tell everyone who you are</div>' +
      '<label for="dotconf-open-name" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);">Your name</label>' +
      '<input id="dotconf-open-name" type="text" placeholder="Your name" autocomplete="name" maxlength="60" style="' + inputCss + '"/>' +
      '<label for="dotconf-open-title" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);">Your title (optional)</label>' +
      '<input id="dotconf-open-title" type="text" placeholder="Title (optional) — e.g. Governor General" autocomplete="organization-title" maxlength="80" style="' + inputCss + '"/>' +
      '<div class="err" role="alert" style="min-height:18px;color:#ff7675;font-size:13px;"></div>' +
      '<button type="button" class="go" style="padding:11px 28px;border-radius:24px;border:none;background:#00b894;color:#fff;font-size:15px;font-weight:700;cursor:pointer;">Join</button>' +
      '<div class="back" style="display:none;flex-direction:column;align-items:center;gap:8px;margin-top:6px;">' +
        '<div style="color:#b2bec3;font-size:13px;">Is one of these you?</div><div class="list" style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;max-width:320px;"></div></div>';
    canvas.appendChild(overlay);
    overlay.querySelector('.cn').textContent = (conf && conf.name) || 'this conference';

    var nameIn = overlay.querySelector('#dotconf-open-name');
    var titleIn = overlay.querySelector('#dotconf-open-title');
    var err = overlay.querySelector('.err');
    var go = overlay.querySelector('.go');
    var back = overlay.querySelector('.back');
    var list = overlay.querySelector('.list');

    // Returning guests (cleared browser, new device): typing finds their earlier entry.
    var timer = null;
    nameIn.addEventListener('input', () => {
      err.textContent = '';
      clearTimeout(timer);
      timer = setTimeout(() => {
        var matches = _matchDotConfParticipants(orchestrator, nameIn.value).filter(p => !p.isHost && (p.selfAdded || _dotconfRoleOf(orchestrator, p.displayID) === 'guest'));
        list.innerHTML = '';
        back.style.display = matches.length ? 'flex' : 'none';
        matches.slice(0, 5).forEach(p => {
          var chip = document.createElement('button');
          chip.type = 'button';
          chip.style.cssText = 'padding:8px 16px;border-radius:20px;border:none;background:#636e72;color:#fff;font-size:14px;font-weight:600;cursor:pointer;';
          chip.textContent = p.name + (p.title ? ' \u00b7 ' + p.title : '');
          chip.onclick = () => _dotconfConfirmIdentity(orchestrator, p, overlay, { askTitle: true });
          list.appendChild(chip);
        });
      }, 180);
    });
    titleIn.addEventListener('input', () => { err.textContent = ''; });

    var submit = async () => {
      var name = nameIn.value.trim(), title = titleIn.value.trim();
      if (name.length < 2) { err.textContent = 'Enter your name to join.'; nameIn.focus(); return; }
      // The host and hosts / producers come in with their own link, not by name: typing
      // their name here would only make a second copy of them.
      var crewTwin = (conf.participants || []).find(p => _dotconfNormalise(p.name) === _dotconfNormalise(name) &&
        (p.isHost || _dotconfRoleOf(orchestrator, p.displayID) !== 'guest'));
      if (crewTwin) {
        err.textContent = (crewTwin.name || 'That person') + ' has a private link for this show — open the link you were sent. Not them? Use a different name.';
        nameIn.focus();
        return;
      }
      // Already on the list (the host added them and sent the link by hand): be that
      // person rather than a second copy. Only on an exact, unambiguous name.
      var listed = _matchDotConfParticipants(orchestrator, name).filter(p =>
        !p.isHost && _dotconfRoleOf(orchestrator, p.displayID) === 'guest' &&
        _dotconfNormalise(p.name) === _dotconfNormalise(name));
      if (listed.length === 1) {
        var me = listed[0];
        if (title && !(me.title || '').trim()) {
          try {
            await _cfApi('POST /' + conf.displayID + '/participant/title?tenantId=' + _getTenantId(orchestrator),
                         { participantDisplayID: me.displayID, title: title });
            me.title = title;
          } catch (e) { console.warn('[dotconf] saving own title failed:', e); }
        }
        _dotconfConfirmIdentity(orchestrator, me, overlay);
        return;
      }
      go.disabled = true; go.textContent = 'Joining\u2026';
      try {
        var resp = await _cfApi('POST /' + conf.displayID + '/participant/self?tenantId=' + _getTenantId(orchestrator),
                                { name: name, title: title });
        var row = resp && resp.participant;
        if (!row || !row.displayID) throw new Error('no participant returned');
        if (!conf.participants) conf.participants = [];
        if (!conf.participants.some(p => p.displayID === row.displayID)) conf.participants.push(row);
        _dotconfConfirmIdentity(orchestrator, row, overlay);
      } catch (e) {
        console.error('[dotconf] join as guest failed:', e);
        go.disabled = false; go.textContent = 'Join';
        err.textContent = /403/.test(String(e && e.message))
          ? 'This conference now uses an invite list. Ask the host to add you.'
          : 'Could not join — please try again.';
      }
    };
    go.onclick = submit;
    [nameIn, titleIn].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); }));
    nameIn.focus();
  }

  function _renderDotConfIdentifyUI(orchestrator) {
    var canvas = document.getElementById('canvas-area');
    if (!canvas) return;

    // Remove any existing identify overlay
    document.getElementById('dotconf-identify-overlay')?.remove();

    var conf = _getCurrentDotConf(orchestrator);
    var confName = conf?.name || "this dotconf";

    if (_dotconfIsOpenConference(conf)) { _renderDotConfOpenJoinUI(orchestrator, canvas, conf); return; }

    var overlay = document.createElement('div');
    overlay.id = 'dotconf-identify-overlay';
    overlay.style.cssText = `
      position: absolute; inset: 0;
      display: flex; flex-direction: column;
      align-items: center; justify-content: center;
      background: rgba(0,0,0,0.55); backdrop-filter: blur(4px);
      z-index: 500; gap: 16px; padding: 32px;
    `;

    overlay.innerHTML = `
      <div style="color:#fff;font-size:22px;font-weight:700;text-align:center;">
        You're invited to<br><span id="dotconf-conf-name" style="color:#00b894;"></span>
      </div>
      <div style="color:#b2bec3;font-size:15px;">Start typing your name to join</div>
      <input id="dotconf-name-input" type="text" placeholder="Your name…"
        autocomplete="off" autocorrect="off" spellcheck="false"
        style="
          width:260px; padding:12px 16px; border-radius:24px;
          border:2px solid #636e72; background:#2d3436; color:#fff;
          font-size:16px; outline:none; text-align:center;
        "/>
      <div id="dotconf-match-list" style="
        display:flex; flex-direction:column; gap:8px;
        width:260px; max-height:220px; overflow-y:auto;
      "></div>
      <div id="dotconf-no-match" style="display:none;color:#b2bec3;font-size:14px;text-align:center;">
        No match found —
        <span id="dotconf-knock-link" style="color:#74b9ff;cursor:pointer;text-decoration:underline;">
          message the organiser
        </span>
      </div>
    `;

    canvas.appendChild(overlay);
    overlay.querySelector('#dotconf-conf-name').textContent = confName;   // host-supplied text — never as HTML

    var input     = overlay.querySelector('#dotconf-name-input');
    var matchList = overlay.querySelector('#dotconf-match-list');
    var noMatch   = overlay.querySelector('#dotconf-no-match');
    var knockLink = overlay.querySelector('#dotconf-knock-link');

    let debounceTimer = null;

    input.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        var query   = input.value;
        // Hosts / producers come in with their own link, so they're not picked by name here.
        var matches = _matchDotConfParticipants(orchestrator, query)
          .filter(p => !p.isHost && _dotconfRoleOf(orchestrator, p.displayID) === 'guest');
        _renderDotConfMatchList(orchestrator, matchList, noMatch, matches, query, overlay);
      }, 180); // debounce — don't fire on every keystroke
    });

    knockLink.addEventListener('click', () => {
      _renderDotConfKnockUI(orchestrator, overlay, input.value);
    });

    input.focus();
  }

  function _renderDotConfMatchList(orchestrator, matchList, noMatch, matches, query, overlay) {
    matchList.innerHTML = '';

    if (query.trim().length < 2) {
      noMatch.style.display = 'none';
      return;
    }

    if (matches.length === 0) {
      noMatch.style.display = 'block';
      return;
    }

    noMatch.style.display = 'none';

    matches.forEach(p => {
      var chip = document.createElement('div');
      chip.style.cssText = `
        padding:10px 20px; border-radius:20px;
        background:#00b894; color:#fff;
        font-size:15px; font-weight:600;
        cursor:pointer; text-align:center;
        transition: background 0.15s;
      `;
      chip.textContent = p.name;
      chip.addEventListener('mouseenter', () => chip.style.background = '#00cec9');
      chip.addEventListener('mouseleave', () => chip.style.background = '#00b894');
      chip.addEventListener('click', () => _dotconfConfirmIdentity(orchestrator, p, overlay, { askTitle: true }));
      matchList.appendChild(chip);
    });

    // Auto-select if only one match and query is long enough to be confident
    if (matches.length === 1 && query.trim().length >= 4) {
      setTimeout(() => {
        // Check the overlay is still showing (user hasn't typed more)
        if (document.getElementById('dotconf-identify-overlay')) {
          var firstChip = matchList.querySelector('div');
          if (firstChip) firstChip.style.background = '#00cec9'; // visual hint
          // Don't auto-confirm — let user click. Just highlight.
        }
      }, 400);
    }
  }

  async function _dotconfConfirmIdentity(orchestrator, participant, overlay, opts) {
    // Picked their name from the list and have no title yet: offer to add one
    // (it goes on their name banner). Guests only — the host sets crew titles.
    if (opts && opts.askTitle && !(participant.title || '').trim() && !participant.isHost &&
        _dotconfRoleOf(orchestrator, participant.displayID) === 'guest') {
      var title = await _dotconfAskTitle(orchestrator, participant, overlay);
      if (title) participant.title = title;
    }
    // Participant has identified themselves
    _saveDotConfContext(orchestrator, participant.displayID);

    // Animate overlay out
    overlay.style.transition = 'opacity 0.3s';
    overlay.style.opacity = '0';
    setTimeout(() => overlay.remove(), 300);

    // Mark viewed — writes to entity store + triggers SSE to host
    await _markDotConfViewed(orchestrator);

    // Re-render so the canvas shows normally
    orchestrator.render();
  }

  // One optional step after picking your name: "Add your title". Resolves with
  // the saved title, or '' when skipped (or if saving fails — never blocks joining).
  function _dotconfAskTitle(orchestrator, participant, overlay) {
    return new Promise(resolve => {
      var conf = _getCurrentDotConf(orchestrator);
      var inputCss = 'width:280px;box-sizing:border-box;padding:12px 16px;border-radius:24px;border:2px solid #636e72;' +
        'background:#2d3436;color:#fff;font-size:16px;outline:none;text-align:center;';
      var box = document.createElement('div');
      box.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:12px;';
      box.innerHTML =
        '<div class="hi" style="color:#fff;font-size:22px;font-weight:700;text-align:center;"></div>' +
        '<div style="color:#b2bec3;font-size:15px;text-align:center;max-width:300px;">Add your title if you like — it shows under your name when you’re on stage.</div>' +
        '<label for="dotconf-own-title" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);">Your title (optional)</label>' +
        '<input id="dotconf-own-title" type="text" maxlength="80" autocomplete="organization-title" placeholder="e.g. Governor General" style="' + inputCss + '"/>' +
        '<div style="display:flex;gap:10px;align-items:center;">' +
          '<button type="button" class="go" style="padding:11px 28px;border-radius:24px;border:none;background:#00b894;color:#fff;font-size:15px;font-weight:700;cursor:pointer;">Continue</button>' +
          '<button type="button" class="skip" style="padding:11px 18px;border-radius:24px;border:none;background:none;color:#b2bec3;font-size:15px;font-weight:600;cursor:pointer;text-decoration:underline;">Skip</button>' +
        '</div>';
      box.querySelector('.hi').textContent = 'Welcome, ' + ((participant.name || '').split(' ')[0] || 'there');
      overlay.replaceChildren(box);
      var input = box.querySelector('input'), go = box.querySelector('.go');
      var finish = v => { resolve(v); };
      box.querySelector('.skip').onclick = () => finish('');
      var save = async () => {
        var t = input.value.trim();
        if (!t) { finish(''); return; }
        go.disabled = true; go.textContent = 'Saving…';
        try {
          await _cfApi('POST /' + conf.displayID + '/participant/title?tenantId=' + _getTenantId(orchestrator),
                       { participantDisplayID: participant.displayID, title: t });
          finish(t);
        } catch (e) {
          console.warn('[dotconf] saving own title failed:', e);
          finish('');
        }
      };
      go.onclick = save;
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
      input.focus();
    });
  }

  // ── Knock UI — shown when no participant match found ──────────────────────

  function _renderDotConfKnockUI(orchestrator, overlay, typedName) {
    // Replace match list content with the knock form
    // The overlay stays, only inner content changes
    var inner = overlay.querySelector('#dotconf-match-list');
    var noMatch = overlay.querySelector('#dotconf-no-match');
    var input   = overlay.querySelector('#dotconf-name-input');

    if (inner)   inner.innerHTML = '';
    if (noMatch) noMatch.style.display = 'none';
    if (input)   input.disabled = true;

    var knockForm = document.createElement('div');
    knockForm.style.cssText = 'display:flex;flex-direction:column;gap:12px;width:260px;';
    knockForm.innerHTML = `
      <div style="color:#fdcb6e;font-size:14px;text-align:center;">
        You're not on the invite list.<br>Send a message to the organiser:
      </div>
      <textarea id="dotconf-knock-msg" rows="3" placeholder="Hi, it's ${typedName || 'me'} — can you add me?"
        style="
          padding:10px 14px; border-radius:12px;
          border:2px solid #636e72; background:#2d3436; color:#fff;
          font-size:14px; outline:none; resize:none; width:100%; box-sizing:border-box;
        ">${typedName ? `Hi, it's ${typedName} — can you add me?` : ''}</textarea>
      <div style="display:flex;gap:8px;">
        <button id="dotconf-knock-back" style="
          flex:1; padding:10px; border-radius:20px; border:2px solid #636e72;
          background:transparent; color:#b2bec3; font-size:14px; cursor:pointer;
        ">Back</button>
        <button id="dotconf-knock-send" style="
          flex:2; padding:10px; border-radius:20px; border:none;
          background:#6c5ce7; color:#fff; font-size:14px;
          font-weight:600; cursor:pointer;
        ">Send message</button>
      </div>
      <div id="dotconf-knock-status" style="color:#b2bec3;font-size:13px;text-align:center;display:none;"></div>
    `;

    overlay.appendChild(knockForm);

    knockForm.querySelector('#dotconf-knock-back').addEventListener('click', () => {
      knockForm.remove();
      if (input) input.disabled = false;
      if (noMatch) noMatch.style.display = 'none';
    });

    knockForm.querySelector('#dotconf-knock-send').addEventListener('click', async () => {
      var msg    = knockForm.querySelector('#dotconf-knock-msg').value.trim();
      var status = knockForm.querySelector('#dotconf-knock-status');
      if (!msg) return;

      knockForm.querySelector('#dotconf-knock-send').disabled = true;

      try {
        var conf = _getCurrentDotConf(orchestrator);
        await _sendDotConfKnock(_getTenantId(orchestrator), conf.displayID, typedName, msg);
        status.style.display  = 'block';
        status.style.color    = '#00b894';
        status.textContent    = '✓ Message sent — the organiser will add you shortly.';

        // Poll the participant list every 5s — when the organiser adds them,
        // re-show the identify UI so they can confirm their name
        _waitForDotConfInvite(orchestrator, typedName);

      } catch (e) {
        status.style.display = 'block';
        status.style.color   = '#e17055';
        status.textContent   = 'Could not send — please try again.';
        knockForm.querySelector('#dotconf-knock-send').disabled = false;
      }
    });
  }

  async function _sendDotConfKnock(tenantId, confDisplayID, name, message) {
    // POST to Spring Boot which broadcasts guest.knock via SSE to the host
    var resp = await fetch(`/newauth/api/conf/${confDisplayID}/knock?tenantId=${tenantId}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ name, message })
    });
    if (!resp.ok) throw new Error('knock failed');
  }

  function _waitForDotConfInvite(orchestrator, typedName) {
    // Poll the app data every 5s after knocking.
    // When a new participant appears whose name fuzzy-matches typedName,
    // dismiss the knock UI and re-show the identify UI.
    let attempts = 0;
    var MAX_ATTEMPTS = 24; // 2 minutes

    var poll = setInterval(async () => {
      attempts++;
      if (attempts > MAX_ATTEMPTS) {
        clearInterval(poll);
        return;
      }

      // Re-fetch the dotconf data
      if (typeof orchestrator.fetchData === 'function') {
        await orchestrator.fetchData();
      }

      var matches = _matchDotConfParticipants(orchestrator, typedName);
      if (matches.length > 0) {
        clearInterval(poll);
        // Remove knock overlay and show identify UI fresh
        document.getElementById('dotconf-identify-overlay')?.remove();
        _renderDotConfIdentifyUI(orchestrator);
      }
    }, 5000);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Updated _markDotConfViewed — now works from saved context, not URL path
  // ─────────────────────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────────────────────
  // Self-view — bottom-right, minimisable to a live video dot
  //
  // States:
  //   expanded  — 16:9 rect, ~240×135px, shows name label + minimise button
  //   minimised — circular dot, ~56px, live video still playing inside
  //
  // Position: fixed bottom-right, 16px margin.
  // State persisted in localStorage so it survives page refresh.
  // ─────────────────────────────────────────────────────────────────────────────

  var SELF_VIEW_EXPANDED_W  = 240;
  var SELF_VIEW_EXPANDED_H  = 135;   // 16:9
  var SELF_VIEW_MIN_SIZE    = 56;    // minimised dot diameter
  var SELF_VIEW_MARGIN      = 16;
  var SELF_VIEW_STORAGE_KEY = 'dotconf_selfview_minimised';

  function _isDotConfSelfViewMinimised() {
    try {
      return localStorage.getItem(SELF_VIEW_STORAGE_KEY) === '1';
    } catch (e) { return false; }
  }

  function _setDotConfSelfViewMinimised(val) {
    try {
      localStorage.setItem(SELF_VIEW_STORAGE_KEY, val ? '1' : '0');
    } catch (e) {}
  }

  /**
   * Create and attach the self-view element.
   * Call once after getUserMedia succeeds (Phase 2).
   * The element is appended to document.body (not the canvas)
   * so it survives canvas.innerHTML = '' on re-render.
   *
   * @param {MediaStream} stream  — local getUserMedia stream
   * @param {string}      name   — participant's display name
   */
  function _renderDotConfSelfView(stream, name) {
    // Remove any existing self-view
    document.getElementById('dotconf-self-view')?.remove();

    var minimised = _isDotConfSelfViewMinimised();

    var wrapper = document.createElement('div');
    wrapper.id = 'dotconf-self-view';
    wrapper.style.cssText = `
      position: fixed;
      bottom: ${SELF_VIEW_MARGIN}px;
      right:  ${SELF_VIEW_MARGIN}px;
      z-index: 1000;
      cursor: pointer;
      transition: width 0.3s ease, height 0.3s ease, border-radius 0.3s ease;
      box-shadow: 0 4px 24px rgba(0,0,0,0.4);
      overflow: hidden;
      background: #2d3436;
      user-select: none;
    `;

    // Video element — always present, always playing
    var video = document.createElement('video');
    video.autoplay    = true;
    video.playsInline = true;
    video.muted       = true;   // always muted — never echo your own audio
    video.srcObject   = stream;
    video.style.cssText = `
      width: 100%; height: 100%;
      object-fit: cover;
      display: block;
      transform: scaleX(-1);  /* mirror — feels more natural */
    `;

    // Minimise/expand button — only visible in expanded state
    var minBtn = document.createElement('div');
    minBtn.id = 'dotdotconf-self-view-minbtn';
    minBtn.title = 'Minimise';
    minBtn.style.cssText = `
      position: absolute; top: 6px; right: 6px;
      width: 22px; height: 22px; border-radius: 50%;
      background: rgba(0,0,0,0.5);
      display: flex; align-items: center; justify-content: center;
      color: #fff; font-size: 13px; line-height: 1;
      transition: opacity 0.2s;
      z-index: 2;
    `;
    minBtn.textContent = '–';

    // Name label — only visible in expanded state
    var label = document.createElement('div');
    label.id = 'dotdotconf-self-view-label';
    label.style.cssText = `
      position: absolute; bottom: 0; left: 0; right: 0;
      padding: 4px 8px;
      background: linear-gradient(transparent, rgba(0,0,0,0.6));
      color: #fff; font-size: 11px; font-weight: 600;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      z-index: 2;
    `;
    label.textContent = `${name} (you)`;

    wrapper.appendChild(video);
    wrapper.appendChild(minBtn);
    wrapper.appendChild(label);
    document.body.appendChild(wrapper);

    // Apply initial state
    _applyDotConfSelfViewState(wrapper, minimised);

    // Toggle on click anywhere on the wrapper
    wrapper.addEventListener('click', (e) => {
      e.stopPropagation();
      var nowMinimised = !_isDotConfSelfViewMinimised();
      _setDotConfSelfViewMinimised(nowMinimised);
      _applyDotConfSelfViewState(wrapper, nowMinimised);
    });

    // Prevent the minimise button click bubbling twice
    minBtn.addEventListener('click', (e) => e.stopPropagation());

    return wrapper;
  }

  function _applyDotConfSelfViewState(wrapper, minimised) {
    var minBtn = wrapper.querySelector('#dotdotconf-self-view-minbtn');
    var label  = wrapper.querySelector('#dotdotconf-self-view-label');

    if (minimised) {
      // Circular dot — live video inside
      wrapper.style.width        = `${SELF_VIEW_MIN_SIZE}px`;
      wrapper.style.height       = `${SELF_VIEW_MIN_SIZE}px`;
      wrapper.style.borderRadius = '50%';
      wrapper.title              = 'Expand self-view';
      if (minBtn) minBtn.style.display = 'none';
      if (label)  label.style.display  = 'none';
    } else {
      // Expanded 16:9 rect
      wrapper.style.width        = `${SELF_VIEW_EXPANDED_W}px`;
      wrapper.style.height       = `${SELF_VIEW_EXPANDED_H}px`;
      wrapper.style.borderRadius = '12px';
      wrapper.title              = 'Click to minimise';
      if (minBtn) minBtn.style.display = 'flex';
      if (label)  label.style.display  = 'block';
    }
  }

  function _updateDotConfSelfViewStream(stream) {
    // Call when track changes (e.g. camera switch) — Phase 2+
    var video = document.querySelector('#dotconf-self-view video');
    if (video) video.srcObject = stream;
  }

  function _removeDotConfSelfView() {
    document.getElementById('dotconf-self-view')?.remove();
  }


  // ─────────────────────────────────────────────────────────────────────────────
  // Video tile layout — pre-render position override
  //
  // We override orchestrator.generateDotPositions() for conf at depth 2.
  // Promoted participants get tile center positions assigned upfront.
  // Their "dot size" passed to _repelPositions is the tile half-diagonal —
  // so the existing repulsion engine pushes all other dots away from tile
  // zones automatically. No post-render repositioning needed.
  //
  // The dot→rect morph is then a pure CSS transition on the same element
  // at the same position. Organic, no jumping.
  // ─────────────────────────────────────────────────────────────────────────────

  // ─────────────────────────────────────────────────────────────────────────────
  // Layout varants
  // ─────────────────────────────────────────────────────────────────────────────

  var TILE_ASPECT        = 16 / 9;
  var NOISE_FLOOR        = 0.08;    // legacy — speech detection now uses the settings below

  // ── Speech detection ─────────────────────────────────────────────────────────
  // Levels are linear (0..1) but loudness is logarithmic, so work in dB.
  //  • Background = the quietest moment in the last ~6 s. Speech always has gaps,
  //    so this tracks the real background; a steady machine (a dryer, a fan)
  //    becomes "background" within a few seconds.
  //  • Speech fluctuates syllable to syllable; machine noise is steady. A sound
  //    must swing by SPEECH_MIN_SWING dB within ~1.6 s to count as speech.
  //  • Two bars above that background: a high one to START speaking (voices
  //    open well above the room; clunks and distant sounds don't), and a lower
  //    one to KEEP speaking (between words a voice drops much closer to the
  //    background). Plus an absolute minimum. Short pauses don't end an utterance.
  //    Tuned on a real recording: a dryer peaked ~15 dB above background,
  //    speech onsets were 17–25 dB above it.
  // Tunable live:  window.app.dotconfSetSensitivity({ minLevel, startDb, aboveFloorDb, minSwingDb, hangMs })
  var SPEECH_MIN_LEVEL    = 0.012;  // ≈ −38 dBFS: anything quieter is never speech
  var SPEECH_START_DB     = 18;     // dB above background to START an utterance
  var SPEECH_ABOVE_FLOOR  = 8;      // dB above background to KEEP an utterance going
  var SPEECH_MIN_SWING    = 6;      // dB of rise-and-fall within the swing window
  var SPEECH_HANG_MS      = 450;    // pauses shorter than this don't end an utterance
  var SPEECH_CONFIRM_TICKS = 5;     // heard readings (200 ms each, ≈1 s) needed before a bubble grows
  var _speechHeardTicks   = {};     // displayID → heard readings in the current utterance
  var SPEECH_FLOOR_TICKS  = 30;     // background window: 30 × 200 ms ≈ 6 s
  var SPEECH_SWING_TICKS  = 8;      // swing window: 8 × 200 ms ≈ 1.6 s
  var _levelHist          = {};     // displayID → recent levels in dB, one per layout tick
  var _noiseFloorDb       = {};     // displayID → background estimate in dB

  function _levelDb(level) { return 20 * Math.log10(Math.max(level, 1e-5)); }

  // Called once per layout tick per person.
  function _updateNoiseFloor(id, level) {
    var h = _levelHist[id] || (_levelHist[id] = []);
    h.push(_levelDb(level));
    if (h.length > SPEECH_FLOOR_TICKS) h.shift();
    // Until there's ~1 s of history, assume a quiet room rather than trusting a few samples.
    _noiseFloorDb[id] = h.length >= 5 ? Math.min.apply(null, h) : Math.min(-50, Math.min.apply(null, h));
  }

  function _levelSwingDb(id) {
    var h = _levelHist[id];
    if (!h || h.length < 2) return 99; // no history yet: don't block on swing
    var recent = h.slice(-SPEECH_SWING_TICKS);
    return Math.max.apply(null, recent) - Math.min.apply(null, recent);
  }

  // inUtterance: already speaking → the lower "keep going" bar applies.
  function _isSpeechLevel(id, level, inUtterance) {
    if (level < SPEECH_MIN_LEVEL) return false;
    var f = _noiseFloorDb[id];
    var bar = inUtterance ? SPEECH_ABOVE_FLOOR : SPEECH_START_DB;
    if (_levelDb(level) < (f === undefined ? -50 : f) + bar) return false;
    return _levelSwingDb(id) >= SPEECH_MIN_SWING;
  }

  function _dotconfSetSensitivity(opts) {
    opts = opts || {};
    if (typeof opts.minLevel === 'number')     SPEECH_MIN_LEVEL   = Math.max(0.001, opts.minLevel);
    if (typeof opts.aboveFloorDb === 'number') SPEECH_ABOVE_FLOOR = Math.max(0, opts.aboveFloorDb);
    if (typeof opts.hangMs === 'number')       SPEECH_HANG_MS     = Math.max(0, opts.hangMs);
    if (typeof opts.minSwingDb === 'number')   SPEECH_MIN_SWING   = Math.max(0, opts.minSwingDb);
    if (typeof opts.startDb === 'number')      SPEECH_START_DB    = Math.max(0, opts.startDb);
    if (typeof opts.confirmTicks === 'number') SPEECH_CONFIRM_TICKS = Math.max(1, Math.round(opts.confirmTicks));
    return { minLevel: SPEECH_MIN_LEVEL, startDb: SPEECH_START_DB, aboveFloorDb: SPEECH_ABOVE_FLOOR,
             confirmTicks: SPEECH_CONFIRM_TICKS,
             minSwingDb: SPEECH_MIN_SWING, hangMs: SPEECH_HANG_MS };
  }
  var MORPH_HYSTERESIS   = 0.38;
  var HOST_CENTER_RADIUS = 135;
  var HOST_MIN_RECT_W    = 0.35;
  var MAX_RECTS          = 4;
  var MAX_FEED_DOTS      = 2;
  var FEED_DOT_SIZE      = 0.22;
  var STICKY_MS          = 2000;
  var CONFIRM_MS         = 600;
  var SNAPSHOT_INTERVAL  = 60000;   // note: 60_000 → 60000, numeric separators are ES2021
  var SNAPSHOT_W         = 320;
  var SNAPSHOT_H         = 180;

  // ── Frozen frame store ───────────────────────────────────────────────────────
  // displayID → data URL of last captured frame
  var _frozenFrames = {};

  // ── Snapshot canvas (reused, created once) ───────────────────────────────────
  let _snapshotCanvas = null;
  let _snapshotCtx    = null;

  function _getSnapshotCanvas() {
    if (!_snapshotCanvas) {
      _snapshotCanvas        = document.createElement('canvas');
      _snapshotCanvas.width  = SNAPSHOT_W;
      _snapshotCanvas.height = SNAPSHOT_H;
      _snapshotCtx           = _snapshotCanvas.getContext('2d');
    }
    return { canvas: _snapshotCanvas, ctx: _snapshotCtx };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Frame capture — lazy, event-driven + 60s insurance
  // ─────────────────────────────────────────────────────────────────────────────

  function _captureFrame(displayID, videoEl) {
    // Capture the current frame from a video element into _frozenFrames.
    // Low-resolution capture — shown as a dot background, not a billboard.
    if (!videoEl || videoEl.readyState < 2) return; // no frame available yet
    if (videoEl.videoWidth === 0) return;            // blank frame
    try {
      var { canvas, ctx } = _getSnapshotCanvas();
      ctx.drawImage(videoEl, 0, 0, SNAPSHOT_W, SNAPSHOT_H);
      _frozenFrames[displayID] = canvas.toDataURL('image/jpeg', 0.7);
    } catch (e) {
      // Cross-origin or security error — silently skip
    }
  }

  function _snapshotAllActiveFeeds() {
    // 60s insurance — snapshot every video element currently playing.
    // Runs only when the tab is visible to avoid wasted work.
    if (document.hidden) return;
    document.querySelectorAll('video.dotconf-tile-video').forEach(video => {
      var displayID = video.closest('[data-displayid]')?.dataset.displayid;
      if (displayID) _captureFrame(displayID, video);
    });
  }

  function _attachTrackEvents(displayID, videoEl) {
    // Wire capture triggers to a video element's track lifecycle.
    // Called when a track is attached in Phase 2.
    var track = videoEl.srcObject?.getVideoTracks()?.[0];
    if (!track) return;

    track.onmute = () => {
      // Track stopped sending — capture the last frame before it goes dark
      _captureFrame(displayID, videoEl);
      _applyFrozenStyle(displayID);
    };

    track.onunmute = () => {
      _removeFrozenStyle(displayID);
    };
  }

  function _initSnapshotScheduler() {
    // Visibility-based snapshot + 60s insurance.
    // Called once from install().
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) _snapshotAllActiveFeeds();
    });
    setInterval(_snapshotAllActiveFeeds, SNAPSHOT_INTERVAL);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Frozen frame styling
  // ─────────────────────────────────────────────────────────────────────────────

  function _applyFrozenStyle(displayID) {
    // Desaturate + blur the dot/tile to signal "stepped away"
    var el = _getDotElement(displayID);
    if (!el) return;

    var frozen = _frozenFrames[displayID];
    if (frozen) {
      el.style.backgroundImage    = `url(${frozen})`;
      el.style.backgroundSize     = 'cover';
      el.style.backgroundPosition = 'center';
    }

    el.style.filter     = 'grayscale(60%) brightness(0.85)';
    el.style.transition = 'filter 0.6s ease';
  }

  function _removeFrozenStyle(displayID) {
    // Restore live feed appearance
    var el = _getDotElement(displayID);
    if (!el) return;
    el.style.backgroundImage = '';
    el.style.filter          = '';
  }

  // ── Dot element cache — rebuilt after each render(), never queried per-tick ──
  var _dotElCache = new Map(); // displayID → dot element

  function _rebuildDotCache() {
    _dotElCache.clear();
    var canvas = document.getElementById('canvas-area');
    if (!canvas) return;
    canvas.querySelectorAll('.dot').forEach(dot => {
      if (dot.itemData?.displayID) _dotElCache.set(dot.itemData.displayID, dot);
    });
    _dotconfTagProducerDots();
  }

  // Producers work off screen: no dot on the canvas, for anyone. (They're managed
  // from People & invites, and appear on stage only as "Producer is talking".)
  function _dotconfTagProducerDots() {
    var orch = typeof window !== 'undefined' && window.app;
    _dotElCache.forEach((dot, pid) => {
      var prod = !!orch && _dotconfIsProducerPid(orch, pid);
      if (dot.classList.contains('dotconf-producer-dot') !== prod) dot.classList.toggle('dotconf-producer-dot', prod);
    });
  }

  function _getDotElement(displayID) {
    // O(1) Map lookup — no DOM query
    return _dotElCache.get(displayID) || null;
  }

  


  // ─────────────────────────────────────────────────────────────────────────────
  // Contact list — stored as JSON array on host.contacts
  //
  // Shape of each contact:
  // {
  //   id:    string,   // client-generated UUID — stable key for dedup
  //   name:  string,
  //   email: string,   // optional
  //   phone: string    // optional
  // }
  //
  // Rules:
  // - At least one of email or phone required
  // - Deduped by email (if present) then phone — same person invited twice
  //   updates name, doesn't create a second entry
  // - Never deleted automatically — host manages their own list
  // ─────────────────────────────────────────────────────────────────────────────



  // Audio level 0..1. Takes the higher of the Web Audio analyser (fine-grained,
  // but can read silence: suspended AudioContext, or Chrome feeding silence from
  // remote WebRTC tracks into Web Audio) and getStats() (always works). A track
  // can sit under two keys in _tracks (browser id and Cloudflare trackName),
  // so check both.
  function _levelOf(t) { return t ? Math.max(t.audioLevel || 0, t.statsLevel || 0) : 0; }

  function _getAudioLevel(displayID) {
      if (displayID === _cachedMyId) {
        var myAudioTrack = _localStream ? _localStream.getAudioTracks()[0] : null;
        if (!myAudioTrack || !myAudioTrack.enabled) return 0;
        return _levelOf(_tracks[myAudioTrack.id]);
      }
      var rosterEntry = _roster[displayID];
      if (!rosterEntry) return 0;
      var t = _tracks[rosterEntry.audioTrackId];
      var browserId = t && t.mediaStreamTrack && t.mediaStreamTrack.id;
      return Math.max(_levelOf(t), browserId ? _levelOf(_tracks[browserId]) : 0);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // generateDotPositions override — conf depth 2
  // ─────────────────────────────────────────────────────────────────────────────

  // One home angle per participant, shared by the pre-call layout and the
  // in-call bubble engine, so a dot keeps its direction from the centre when
  // the call starts. Golden-angle steps over the hash-sorted list: evenly
  // spread, and identical on every screen (same participants → same angles).
  var DOTCONF_GOLDEN = Math.PI * (3 - Math.sqrt(5));

  function _dotconfHomeAngles(participants, hostDisplayID) {
    var ids = (participants || [])
      .map(p => p && p.displayID)
      .filter(id => id && id !== hostDisplayID);
    ids.sort((a, b) => _bubbleHash(a) - _bubbleHash(b) || (a < b ? -1 : a > b ? 1 : 0));
    var angles = new Map();
    ids.forEach((id, k) => angles.set(id, k * DOTCONF_GOLDEN));
    return angles;
  }

  function _dotconfGeneratePositions(items, entityType, margin, orchestrator, originalFn) {
    if (orchestrator.currentApp?.id !== 'conf' ||
        orchestrator.currentPath?.length !== 2 ||
        entityType !== 'participant') {
      return originalFn(items, entityType, margin);
    }

    var canvas = document.getElementById('canvas-area');
    if (!canvas || !items || !items.length) return originalFn(items, entityType, margin);

    var W  = canvas.offsetWidth  || 800;
    var H  = canvas.offsetHeight || 600;
    var cx = W / 2, cy = H / 2;
    var m  = Math.max(margin || 0, 40);

    var hostDisplayID = _getHostDisplayID(orchestrator);
    // Keep the centre clear: the host's tile during a call, the "+" button before one.
    var hostP = items.find(it => it.displayID === hostDisplayID);
    var hostPreview = !orchestrator._dotconfCallLive && hostP &&
      (hostP.presenceState === 'live' || hostP.presenceState === 'audio_only') &&
      _dotconfIsViewer(orchestrator) && hostDisplayID !== _getMyDotConfParticipantDisplayID(orchestrator);
    var shorter = Math.min(W, H);
    // Clear centre for: the host's tile in a call, the host's preview tile, or just the "+" button.
    var keepOut = orchestrator._dotconfCallLive ? HOST_CENTER_RADIUS : (hostPreview ? shorter * 0.26 : 80);
    var rx = Math.max(keepOut + 20, cx - m);
    var ry = Math.max(keepOut + 20, cy - m);


    var hash = function(s) {
      var h = 0x811c9dc5;
      for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
      return h;
    };
    var keyOf = (it, i) => String(it.displayID || it.ID || it.name || ('item_' + i));

    // Inner band: everyone who isn't gone. Outer band: people who have left.
    var inner = [], outer = [];
    items.forEach((it, i) => {
      if (it.displayID === hostDisplayID) return;
      (it.presenceState === 'left' ? outer : inner).push(i);
    });
    var byHash = (a, b) => hash(keyOf(items[a], a)) - hash(keyOf(items[b], b));
    inner.sort(byHash);
    outer.sort(byHash);

    var positions = new Array(items.length);
    var GOLDEN = DOTCONF_GOLDEN; // ~137.5°: successive points never line up
    var homeAngles = _dotconfHomeAngles(items, hostDisplayID); // same angles the call uses

    // Sunflower spiral within the annulus band [t0, t1] (0 = edge of keep-out, 1 = canvas edge).
    function place(list, t0, t1, rotation) {
      var n = list.length;
      list.forEach((idx, k) => {
        var t = Math.sqrt(t0 * t0 + (t1 * t1 - t0 * t0) * (k + 0.5) / n); // area-uniform
        var hid = items[idx] && items[idx].displayID;
        var a = homeAngles.has(hid) ? homeAngles.get(hid) : rotation + k * GOLDEN;
        positions[idx] = {
          x: cx + Math.cos(a) * (keepOut + t * (rx - keepOut)),
          y: cy + Math.sin(a) * (keepOut + t * (ry - keepOut)),
          _isHost: false
        };
      });
    }

    if (inner.length && outer.length) {
      place(inner, 0,    0.6, 0);
      place(outer, 0.75, 1,   Math.PI / 7); // offset so the two bands don't share spokes
    } else {
      place(inner.length ? inner : outer, 0, 1, 0);
    }

    // Host (and anything unplaced) → centre, keeping the array aligned with items.
    items.forEach((it, i) => {
      if (!positions[i]) positions[i] = { x: cx, y: cy, _isHost: it.displayID === hostDisplayID };
    });
    return positions;
  }
  

  // ─────────────────────────────────────────────────────────────────────────────
  // Video tile helpers
  // ─────────────────────────────────────────────────────────────────────────────

  function _attachVideoToTile(tileEl, displayID, videoTrackId, orchestrator) {
      var isLocal = orchestrator && displayID === _getMyDotConfParticipantDisplayID(orchestrator);

      var mediaStreamTrack;
      if (isLocal) {
        mediaStreamTrack = _localStream ? _localStream.getVideoTracks()[0] : null;
      } else {
        var trackEntry = _tracks[videoTrackId];
        mediaStreamTrack = trackEntry?.mediaStreamTrack;
      }
      if (!mediaStreamTrack) return;

      let video = tileEl.querySelector('video.dotconf-tile-video');
      if (!video) {
        video             = document.createElement('video');
        video.className   = 'dotconf-tile-video';
        video.autoplay    = true;
        video.playsInline = true;
        video.muted       = isLocal ? true : false;
        video.style.cssText = `
          position: absolute; inset: 0;
          width: 100%; height: 100%;
          object-fit: cover; border-radius: inherit; z-index: 1;
          ${isLocal ? 'transform: scaleX(-1);' : ''}
        `;
        tileEl.setAttribute('data-displayid', displayID);
        tileEl.appendChild(video);
      }
      
      _dotconfEnsureTileLabel(tileEl, displayID, orchestrator);

      // Only touch srcObject if the underlying TRACK changed — not on every
      // resize tick. Comparing the track itself (not a freshly-wrapped
      // MediaStream, which is never === across calls) avoids restarting
      // playback dozens of times per second once audio-driven resizing
      // started actually firing.
      var currentTrack = video.srcObject?.getVideoTracks?.()[0];
      if (currentTrack !== mediaStreamTrack) {
        var stream = new MediaStream([mediaStreamTrack]);
        video.srcObject = stream;
        if (!isLocal) _attachTrackEvents(displayID, video);
      }
  }

  function _removeTileVideo(tileEl) {
    var video = tileEl.querySelector('video.dotconf-tile-video');
    if (video) { video.srcObject = null; video.remove(); }
    
    tileEl.querySelector('.dotconf-tile-name')?.remove();
    tileEl.querySelector('.dotconf-tile-actions')?.remove();
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // Hover: info card on dots, name label + host actions on video tiles,
  // and mic/camera state shared with everyone.
  // ─────────────────────────────────────────────────────────────────────────────

  var _mediaState      = {};   // participantDisplayID → { micMuted, cameraOff }
  var _hoverCardEl     = null;
  var _hoverCardPid    = null;
  var _hoverHideTimer  = null;
  var DOTCONF_IN_CALL  = ['joining', 'live', 'audio_only', 'listening'];

  function _dotconfReportMedia(orchestrator) {
    if (_cachedMyId) {
      _mediaState[_cachedMyId] = { micMuted: !!_micMuted, cameraOff: !!_cameraOff };
      _dotconfRefreshTileLabel(_cachedMyId);
    }
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_mySessionId) return;
    _cfApi('POST /' + conf.displayID + '/participant/media?tenantId=' + _getTenantId(orchestrator),
      { sessionId: _mySessionId, micMuted: !!_micMuted, cameraOff: !!_cameraOff })
      .catch(e => console.warn('[dotconf] media state update failed:', e));
      
    _dotconfUploadSnapshot(orchestrator);     // fresh frame on camera-on, clears it on camera-off
  }

  // ── Status text ───────────────────────────────────────────────────────────────

  function _dotconfAgo(ts) {
    var s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return 'just now';
    var m = Math.floor(s / 60); if (m < 60) return m + ' min ago';
    var h = Math.floor(m / 60); if (h < 24) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }

  function _dotconfDuration(ts) {
    var m = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    return m < 60 ? m + ' min' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  }

  function _dotconfStatusText(p) {
    switch (p.presenceState) {
      case 'added':   return 'Not invited yet';
      case 'invited': return 'Invited' + (p.invitedAt ? ' ' + _dotconfAgo(p.invitedAt) : '');
      case 'viewed':  return 'Opened the link' + (p.viewedAt ? ' ' + _dotconfAgo(p.viewedAt) : '');
      case 'joining': return 'Joining…';
      case 'live': case 'audio_only': case 'listening':
        return 'In the call' + (p.joinedAt ? ' · ' + _dotconfDuration(p.joinedAt) : '');
      case 'left':
        return 'Left' + (p.leftAt ? ' at ' + new Date(p.leftAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');
      default: return '';
    }
  }

  // ── Entry point (called by the orchestrator's hover listener) ────────────────

  function _dotconfOnDotHover(orchestrator, dot, item) {
    if (!dot || !item || !item.displayID) return;
    if (!dot.matches(':hover')) return; // pointer already left during the hover delay
    var isTile = dot.dataset.morphed === 'true' || dot.dataset.tier === 'feedDot';
    if (isTile) _dotconfShowTileActions(orchestrator, dot, item.displayID);
    else        _dotconfShowCard(orchestrator, dot, item.displayID);
  }

  // ── Card on presence dots ─────────────────────────────────────────────────────

  function _dotconfShowCard(orchestrator, dot, pid) {
    var conf = _getCurrentDotConf(orchestrator);
    var p = (conf?.participants || []).find(x => x.displayID === pid);
    if (!p) return;
    _dotconfHideCard();

    var isMe   = pid === _getMyDotConfParticipantDisplayID(orchestrator);
    var inCall = DOTCONF_IN_CALL.includes(p.presenceState);
    var media  = _mediaState[pid] || {};

    var card = document.createElement('div');
    card.id = 'dotconf-hover-card';
    card.setAttribute('role', 'tooltip');
    card.style.cssText = 'position:fixed;z-index:1200;min-width:180px;max-width:260px;background:#fff;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,0.18);padding:10px 12px;font-size:13px;color:#2d3436;';

    var head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:6px;';
    var nameEl = document.createElement('div');
    nameEl.textContent = (p.name || 'Unnamed') + (isMe ? ' (You)' : '');
    nameEl.style.cssText = 'font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    head.appendChild(nameEl);
    var cardRole = _dotconfRoleOf(orchestrator, pid);
    if (p.isHost || cardRole !== 'guest') {
      var chip = document.createElement('span');
      var prod = cardRole === 'producer';
      chip.textContent = prod ? 'PRODUCER' : 'HOST';
      chip.style.cssText = 'font-size:10px;font-weight:700;letter-spacing:.06em;padding:2px 7px;border-radius:999px;' +
        (prod ? 'background:#f3f0ff;color:#5f3dc4;' : 'background:#e7f5ff;color:#1864ab;');
      head.appendChild(chip);
    }
    card.appendChild(head);

    var status = document.createElement('div');
    status.textContent = _dotconfStatusText(p);
    status.style.cssText = 'margin-top:3px;font-size:12px;color:#636e72;';
    card.appendChild(status);

    if (inCall && (media.micMuted || media.cameraOff)) {
      var m = document.createElement('div');
      m.textContent = [media.micMuted ? '🔇 Muted' : '', media.cameraOff ? '📷 Camera off' : ''].filter(Boolean).join(' · ');
      m.style.cssText = 'margin-top:4px;font-size:12px;color:#2d3436;';
      card.appendChild(m);
    }

    var isOwnerRow = pid === _dotconfOwnerPid(orchestrator);
    if (_dotconfCanRun(orchestrator) && !isOwnerRow && !isMe) {
      var contact = document.createElement('div');
      contact.style.cssText = 'margin-top:8px;display:flex;flex-direction:column;gap:3px;font-size:12px;color:#495057;';
      [[p.contactemail, 'No email'], [p.contactphone, 'No phone']].forEach(([v, none]) => {
        var line = document.createElement('div');
        line.textContent = v || none;
        line.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' + (v ? '' : 'color:#868e96;');
        contact.appendChild(line);
      });
      card.appendChild(contact);
      var actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;margin-top:10px;';
      var edit = _dotconfCardButton('Edit', false, () => { _dotconfHideCard(); _dotconfOpenEditParticipant(orchestrator, p); });
      edit.style.background = '#4c6ef5'; edit.style.borderColor = '#4c6ef5'; edit.style.color = '#fff';
      actions.appendChild(edit);
      actions.appendChild(_dotconfCardButton('Copy link', false, async () => {
        _dotconfHideCard();
        try {
          await navigator.clipboard.writeText(await _dotconfEnsureLink(orchestrator, p));
          if (typeof orchestrator.showNotification === 'function') {
            orchestrator.showNotification(_dotconfRoleOf(orchestrator, pid) === 'guest' ? 'Guest link copied.' : (p.name || 'Their') + '’s own link copied.');
          }
        } catch (e) {
          if (e && e.message === 'no-crew-key') _dotconfCrewLinkError(e);
          else { console.error('[dotconf] copy link failed:', e); _showError('Could not copy the link.'); }
        }
      }));
      if (inCall && orchestrator._dotconfCallLive) {
        actions.appendChild(_dotconfCardButton('Pin', false, () => {
          _dotconfHideCard();
          _dotconfPinParticipant(orchestrator, pid);
        }));
      }
      actions.appendChild(_dotconfCardButton('Remove', true, () => {
        _dotconfHideCard();
        _dotconfConfirmRemove(orchestrator, p);
      }));
      card.appendChild(actions);
    }

    document.body.appendChild(card);
    _dotconfPositionCard(card, dot);
    _hoverCardEl = card;
    _hoverCardPid = pid;

    card.addEventListener('mouseenter', () => clearTimeout(_hoverHideTimer));
    card.addEventListener('mouseleave', _dotconfScheduleHide);
    if (!dot.dataset.dotconfHoverOut) {
      dot.dataset.dotconfHoverOut = '1';
      dot.addEventListener('mouseleave', _dotconfScheduleHide);
    }
    setTimeout(() => document.addEventListener('pointerdown', _dotconfOutsideTap), 0);
  }

  // ── Context bar (show / call page) ────────────────────────────────────────────
  // Left: back (owner only) · show name · SHOW / LIVE · who's here · your role.
  // Right, one group: the main action (Start / Join call, or the layout picker in
  // the call) · Invite · ⋯ (Brand kit, Copy guest link, End call for everyone).
  var DOTCONF_ICON = {
    back:   '<path d="M15 18l-6-6 6-6"></path>',
    phone:  '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"></path>',
    mail:   '<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M3 7l9 6 9-6"></path>',
    brand:  '<circle cx="12" cy="12" r="9"></circle><circle cx="8.5" cy="10" r="1.2"></circle><circle cx="12" cy="7.5" r="1.2"></circle><circle cx="15.5" cy="10" r="1.2"></circle><path d="M12 21a3 3 0 0 1 0-6h2"></path>',
    link:   '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"></path><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"></path>',
    end:    '<circle cx="12" cy="12" r="9"></circle><path d="M8 12h8"></path>',
    leave:  '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><path d="M16 17l5-5-5-5"></path><path d="M21 12H9"></path>'
  };
  function _dotconfSvg(name, size) {
    return '<svg width="' + (size || 15) + '" height="' + (size || 15) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + DOTCONF_ICON[name] + '</svg>';
  }

  function _dotconfPill(label, icon, kind) {
    var b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = (icon ? _dotconfSvg(icon) : '') + '<span></span>';
    b.querySelector('span').textContent = label;
    var filled = kind === 'go';
    if (kind === 'leave') {
      b.className = 'dotconf-pill';
      b.style.cssText = 'box-sizing:border-box;height:28px;display:inline-flex;align-items:center;gap:7px;padding:0 14px;border-radius:999px;font-size:13px;font-weight:600;cursor:pointer;flex:none;border:1px solid #ffa8a8;background:#fff;color:#c92a2a;';
      b.onmouseenter = () => { b.style.background = '#fff5f5'; };
      b.onmouseleave = () => { b.style.background = '#fff'; };
      return b;
    }
    b.className = 'dotconf-pill';
    b.style.cssText = 'box-sizing:border-box;height:28px;display:inline-flex;align-items:center;gap:7px;padding:0 14px;border-radius:999px;font-size:13px;font-weight:600;cursor:pointer;flex:none;' +
      (filled ? 'border:1px solid #2f9e44;background:#2f9e44;color:#fff;' : 'border:1px solid #ced4da;background:#fff;color:#495057;');
    b.onmouseenter = () => { if (!b.disabled) b.style.filter = 'brightness(0.96)'; };
    b.onmouseleave = () => { b.style.filter = ''; };
    return b;
  }

  function _dotconfEnsureBarCss() {
    if (document.getElementById('dotconf-cbar-css')) return;
    var st = document.createElement('style');
    st.id = 'dotconf-cbar-css';
    st.textContent =
      '@media (max-width: 640px) {' +
      ' .dotconf-cbar-actions { flex: 1 0 100% !important; margin-left: 0 !important; justify-content: center !important; position: relative; padding: 0 40px; box-sizing: border-box; }' +
      ' .dotconf-cbar-more { position: absolute; right: 0; top: 50%; transform: translateY(-50%); }' +
      ' .dotconf-acc-chip span { display: none; } .dotconf-acc-chip { padding: 0 7px !important; }' +
      ' .dotconf-pill { height: 36px !important; } .dotconf-pill-round { width: 36px !important; }' +
      ' .dotconf-layout-label { display: none; }' +
      // Phones: live = a red dot (no SHOW / CALL label), the count only while live, no "you're the host".
      ' .dotconf-mode-chip { display: none !important; }' +
      ' .dotconf-mode-chip.live { display: inline-block !important; width: 9px; height: 9px; padding: 0 !important; font-size: 0 !important; box-shadow: 0 0 0 3px rgba(224,49,49,.2); }' +
      ' .dotconf-cbar-info { font-size: 0 !important; }' +
      ' .dotconf-cbar-info::after { content: attr(data-short); font-size: 13px; }' +
      '}';
    document.head.appendChild(st);
  }

  // The back arrow only makes sense for someone who can open the list. A host given
  // the show's link is a data owner too, but has never seen (and can't open) the list,
  // so the arrow shows only in a browser that has rendered the list before.
  function _dotconfListKey(orch) {
    try { return 'dotconf-list-seen:' + orch.getAppUrl(orch.currentPath.slice(0, 1)); } catch (_) { return null; }
  }
  function _dotconfMarkListSeen(orch) {
    var k = _dotconfListKey(orch);
    try { if (k) localStorage.setItem(k, '1'); } catch (_) {}
  }
  function _dotconfHasSeenList(orch) {
    var k = _dotconfListKey(orch);
    try { return !!k && localStorage.getItem(k) === '1'; } catch (_) { return false; }
  }

  // The owner's list of conferences (depth 1): whose, how many, Add by link.
  // ── "You were in this call — Rejoin" ─────────────────────────────────────
  // Being in a call is remembered in sessionStorage (this tab only, survives a
  // reload, gone when the tab closes). After a reload, if the call is still live,
  // offer to jump back in. Leaving on purpose or the call ending clears it.
  var DOTCONF_INCALL_KEY = 'dotconf_incall_';
  var DOTCONF_REJOIN_MAX_MS = 30 * 60 * 1000;   // a reload more than 30 min later isn't "just now"
  function _dotconfMarkInCall(conf, on) {
    if (!conf || !conf.displayID) return;
    try {
      if (on) sessionStorage.setItem(DOTCONF_INCALL_KEY + conf.displayID, String(Date.now()));
      else sessionStorage.removeItem(DOTCONF_INCALL_KEY + conf.displayID);
    } catch (_) {}
  }
  function _dotconfWasInCall(conf) {
    try {
      var at = +sessionStorage.getItem(DOTCONF_INCALL_KEY + conf.displayID);
      return at > 0 && Date.now() - at < DOTCONF_REJOIN_MAX_MS;
    } catch (_) { return false; }
  }
  function _dotconfRejoinPrompt(orchestrator, conf, confStatus) {
    var el = document.getElementById('dotconf-rejoin');
    var live = confStatus === 'live' || conf.status === 'live';
    if (!live && conf.status === 'ended') _dotconfMarkInCall(conf, false);   // nothing to rejoin
    var want = live && !orchestrator._dotconfCallLive && !orchestrator._dotconfJoining &&
               !document.getElementById('dotconf-preview-widget') && _dotconfWasInCall(conf);
    if (!want) { if (el) el.remove(); return; }
    if (el) return;
    if (!document.getElementById('dotconf-rejoin-css')) {
      var st = document.createElement('style');
      st.id = 'dotconf-rejoin-css';
      st.textContent =
        '#dotconf-rejoin{position:fixed;left:50%;top:84px;transform:translateX(-50%);z-index:1200;display:flex;align-items:center;gap:12px;' +
          'padding:10px 10px 10px 14px;border-radius:14px;background:#fff;color:#1b2140;box-shadow:0 10px 30px rgba(20,26,44,.18),0 0 0 1px rgba(20,26,44,.06);' +
          'font-size:13px;max-width:calc(100vw - 32px);box-sizing:border-box;animation:dcs-rj .25s ease-out}' +
        '@keyframes dcs-rj{from{opacity:0;transform:translate(-50%,-6px)}to{opacity:1;transform:translate(-50%,0)}}' +
        '#dotconf-rejoin .ic{width:32px;height:32px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;background:#ebfbee;color:#2f9e44}' +
        '#dotconf-rejoin .tx{display:flex;flex-direction:column;gap:1px;min-width:0}' +
        '#dotconf-rejoin .tx b{font-size:13.5px}' +
        '#dotconf-rejoin .tx span{color:#5b6283;font-size:12px}' +
        '#dotconf-rejoin .go{all:unset;cursor:pointer;flex:none;padding:8px 16px;border-radius:999px;background:#2f9e44;color:#fff;font-weight:700;font-size:13px}' +
        '#dotconf-rejoin .go:hover{background:#2b8a3e}' +
        '#dotconf-rejoin .x{all:unset;cursor:pointer;flex:none;width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#868e96;font-size:18px}' +
        '#dotconf-rejoin .x:hover{background:#f1f3f5;color:#495057}' +
        '#dotconf-rejoin button:focus-visible{outline:2px solid #4c6ef5;outline-offset:2px}' +
        '@media (max-width:480px){#dotconf-rejoin{top:72px;width:calc(100vw - 24px)}#dotconf-rejoin .tx span{display:none}}';
      document.head.appendChild(st);
    }
    el = document.createElement('div');
    el.id = 'dotconf-rejoin';
    el.setAttribute('role', 'alert');
    el.innerHTML =
      '<div class="ic"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg></div>' +
      '<div class="tx"><b>You were in this ' + (_dotconfIsShow(conf) ? 'show' : 'call') + '</b><span>The page reloaded and took you out. It’s still going.</span></div>' +
      '<button type="button" class="go">Rejoin</button><button type="button" class="x" aria-label="Dismiss">×</button>';
    el.querySelector('.go').onclick = () => {
      el.remove();
      if (typeof orchestrator.dotconfJoin === 'function') orchestrator.dotconfJoin(orchestrator);
    };
    el.querySelector('.x').onclick = () => { _dotconfMarkInCall(conf, false); el.remove(); };
    document.body.appendChild(el);
  }

  // ── Copies (fork) ───────────────────────────────────────────────────────────
  // The platform's top-bar fork button does the UI for every app (owner: copy link +
  // Allow copies; visitor: "Make this your show"). The server's forkEntity drops
  // participants and scrubs large items. DotConf adds two things:
  //   • the look: a show's look is usually its host's CHANNEL kit, which isn't part of
  //     the copy — so when someone presses "Make this your show", this browser keeps
  //     the show's effective kit (images removed) and the new show takes it as its
  //     episode kit the first time its new owner opens it;
  //   • the fork button is hidden during a call.
  var DOTCONF_FORK_KIT = 'dotconf_fork_kit';
  var DOTCONF_KIT_SCRUB_OVER = 4096;   // chars — any longer string (an image) isn't carried over

  // Images and anything else big are left behind; the new owner adds their own.
  function _dotconfScrubKit(v) {
    if (typeof v === 'string') return v.length > DOTCONF_KIT_SCRUB_OVER ? null : v;
    if (Array.isArray(v)) return v.map(_dotconfScrubKit);
    if (v && typeof v === 'object') {
      var o = {};
      Object.keys(v).forEach(k => { o[k] = _dotconfScrubKit(v[k]); });
      return o;
    }
    return v;
  }

  // Someone presses "Make this your show" in the platform's fork card (from the
  // top-bar fork button or a /frk_… link): keep this show's look for the copy.
  function _dotconfWatchForkClicks(orch) {
    if (window._dotconfForkWatch) return;
    window._dotconfForkWatch = true;
    var st = document.createElement('style');
    st.textContent = 'body.dotconf-in-call #header-fork-btn{display:none!important}';
    document.head.appendChild(st);
    document.addEventListener('click', (e) => {
      if (!e.target.closest || !e.target.closest('#fork-add-btn')) return;
      if (orch.currentApp?.id !== 'conf') return;
      var conf = _getCurrentDotConf(orch);
      if (!conf) return;
      try {
        var kit = _dotconfScrubKit(_brandEffective(conf));
        sessionStorage.setItem(DOTCONF_FORK_KIT, JSON.stringify({ kit: kit, from: conf.displayID, at: Date.now() }));
      } catch (ex) { console.warn('[dotconf] could not keep the look for the copy:', ex); }
    }, true);   // capture: before the card closes itself
  }

  // The new owner opens the copy for the first time: give it the look it was made from.
  function _dotconfApplyForkedKit(orch, conf) {
    if (!_dotconfIsOwner(orch)) return;
    var pend;
    try { pend = JSON.parse(sessionStorage.getItem(DOTCONF_FORK_KIT) || 'null'); } catch (_) { pend = null; }
    if (!pend || !pend.kit) return;
    var fresh = Date.now() - (pend.at || 0) < 30 * 60 * 1000;
    var isCopy = conf.displayID !== pend.from && Number(conf.timestamp || 0) >= (pend.at || 0) - 5000;
    if (!fresh) { try { sessionStorage.removeItem(DOTCONF_FORK_KIT); } catch (_) {} return; }
    if (!isCopy) return;
    try { sessionStorage.removeItem(DOTCONF_FORK_KIT); } catch (_) {}
    _cfApi('POST /' + conf.displayID + '/brandkit?tenantId=' + _getTenantId(orch), { scope: 'episode', kit: pend.kit })
      .then(() => _dotconfLoadBrand(orch, true))
      .catch(e => console.warn('[dotconf] applying the copied look failed:', e));
  }

  // ── Crew: "Keep all your shows in one place" ──────────────────────────────
  // A host / producer (not the owner) on a show page, not in a call, gets a card:
  //   • no workspace of their own on this browser → "Create my workspace": the
  //     platform's own Add-account form (pre-filled from their participant row);
  //     once their new list opens, THIS show is added by its crew link — whether
  //     or not an email matched — and _dotconfOwnerRegister brings in the rest.
  //   • they have one → "Add to my workspace" (POST /owner/link/add).
  // Dismissed per show on this device.
  var DOTCONF_PENDING_CREW = 'dotconf_pending_crew';
  var _wsCheck = {};   // confDisplayID → 'pending' | { found, email }
  function _esc(t) { return String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
  var DOTCONF_WS_OFF = 'dotconf_ws_strip_off:';

  // This show is already in your workspace (or you said not now) — no card for it here.
  function _dotconfWsDone(confDisplayID) {
    try { if (confDisplayID) localStorage.setItem(DOTCONF_WS_OFF + confDisplayID, '1'); } catch (_) {}
  }

  // Where a host / producer's own workspace is, for this show's back arrow. Set when
  // the show reaches their workspace (or they open it from there). Per device.
  var DOTCONF_HOME = 'dotconf_home:';
  function _dotconfSetCrewHome(confDisplayID, url) {
    try { if (confDisplayID && url) localStorage.setItem(DOTCONF_HOME + confDisplayID, url); } catch (_) {}
  }
  function _dotconfCrewHome(confDisplayID) {
    try { return confDisplayID ? localStorage.getItem(DOTCONF_HOME + confDisplayID) : null; } catch (_) { return null; }
  }

  function _dotconfOwnSpaceId(orch) {
    // A saved context that starts with a raw UUID is a space you own; one that starts
    // with a hash is a page you visited (e.g. this very show's owner).
    try {
      var ctxs = (typeof orch.getLastViewedContext === 'function' && orch.getLastViewedContext('conf')) || [];
      var own = ctxs.find(c => c && Array.isArray(c.path) && c.path.length && _dotconfIsRealUuid(c.path[0]));
      return own ? own.path[0] : null;
    } catch (_) { return null; }
  }

  function _dotconfMyCrewLink(orch, conf) {
    var auth = _crewAuthFor(conf && conf.displayID);
    var ids = _dotconfPathIds(location.pathname);
    var d = auth ? auth.lastIndexOf('.') : -1;
    var tenant = (ids && ids.tenantId) || (orch.currentPath && orch.currentPath[0] && orch.currentPath[0].displayID);
    if (d < 1 || !tenant) return null;
    return { tenantId: tenant, confDisplayID: conf.displayID, participantDisplayID: auth.slice(0, d), key: auth.slice(d + 1) };
  }

  function _dotconfCrewWorkspaceStrip(orch, conf) {
    var el = document.getElementById('dotconf-ws');
    var off = false;
    try { off = !!localStorage.getItem(DOTCONF_WS_OFF + conf.displayID); } catch (_) {}
    var link = !_dotconfIsOwner(orch) && _dotconfCanRun(orch) ? _dotconfMyCrewLink(orch, conf) : null;
    var want = !!link && !off && !orch._dotconfCallLive && !orch._dotconfJoining &&
               !document.getElementById('dotconf-rejoin') && !document.getElementById('dotconf-preview-widget');
    if (!want) { if (el) el.remove(); return; }
    if (el) return;
    var ownSpace = _dotconfOwnSpaceId(orch);

    // Not on this device — ask the server whether the email the host gave them already
    // has a workspace (checked with their crew key; it also adds this show to it).
    // No card until we know, so it never says "you don't have one" wrongly.
    var chk = _wsCheck[conf.displayID];
    if (!ownSpace && !chk) {
      _wsCheck[conf.displayID] = 'pending';
      _cfApi('GET /' + conf.displayID + '/crew/workspace?tenantId=' + _getTenantId(orch))
        .then(r => { _wsCheck[conf.displayID] = r || { found: 0 }; })
        .catch(() => { _wsCheck[conf.displayID] = { found: 0 }; })
        .then(() => _dotconfCrewWorkspaceStrip(orch, conf));
      return;
    }
    if (chk === 'pending') return;
    var known = !ownSpace && chk && chk.found > 0 ? chk : null;

    if (!document.getElementById('dotconf-ws-css')) {
      var st = document.createElement('style');
      st.id = 'dotconf-ws-css';
      st.textContent =
        '#dotconf-ws{position:fixed;left:50%;top:84px;transform:translateX(-50%);z-index:1150;display:flex;align-items:center;gap:12px;' +
          'padding:9px 9px 9px 12px;border-radius:14px;background:#fff;color:#1b2140;box-shadow:0 10px 30px rgba(20,26,44,.16),0 0 0 1px rgba(20,26,44,.06);' +
          'font-size:13px;max-width:calc(100vw - 32px);box-sizing:border-box;animation:dcs-rj .25s ease-out}' +
        '#dotconf-ws .ic{width:32px;height:32px;border-radius:10px;flex:none;display:flex;align-items:center;justify-content:center;background:#edf2ff;color:#4c6ef5}' +
        '#dotconf-ws .tx{display:flex;flex-direction:column;gap:1px;min-width:0}' +
        '#dotconf-ws .tx b{font-size:13.5px}' +
        '#dotconf-ws .tx span{color:#5b6283;font-size:12px}' +
        '#dotconf-ws .go{all:unset;cursor:pointer;flex:none;padding:8px 14px;border-radius:999px;background:#4c6ef5;color:#fff;font-weight:700;font-size:13px;white-space:nowrap}' +
        '#dotconf-ws .go:hover{background:#4263eb}' +
        '#dotconf-ws .go[disabled]{opacity:.6;cursor:default}' +
        '#dotconf-ws .x{all:unset;cursor:pointer;flex:none;width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#868e96;font-size:18px}' +
        '#dotconf-ws .x:hover{background:#f1f3f5;color:#495057}' +
        '#dotconf-ws button:focus-visible{outline:2px solid #4c6ef5;outline-offset:2px}' +
        '@keyframes dcs-rj{from{opacity:0;transform:translate(-50%,-6px)}to{opacity:1;transform:translate(-50%,0)}}' +
        '#dotconf-ws{max-width:min(640px,calc(100vw - 32px))}' +
        '#dotconf-ws .tx span{line-height:1.4}' +
        // Phone: message on top (icon · text · ×), the button full width underneath
        '@media (max-width:480px){#dotconf-ws{top:72px;width:calc(100vw - 24px);display:grid;grid-template-columns:32px 1fr 28px;align-items:start;gap:8px 10px;padding:12px}' +
          '#dotconf-ws .tx span{font-size:12px}' +
          '#dotconf-ws .x{grid-column:3;grid-row:1}' +
          '#dotconf-ws .go{grid-column:1/-1;grid-row:2;text-align:center;padding:10px 14px}}';
      document.head.appendChild(st);
    }
    el = document.createElement('div');
    el.id = 'dotconf-ws';
    el.setAttribute('role', 'region');
    el.setAttribute('aria-label', 'Your workspace');
    el.innerHTML =
      '<div class="ic"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="3" y="4" width="18" height="5" rx="1.5"/><rect x="3" y="11" width="18" height="5" rx="1.5"/><path d="M7 20h10"/></svg></div>' +
      '<div class="tx"><b>' + (ownSpace ? 'Add this show to your workspace'
                             : known ? 'You already have a workspace'
                             : 'You don’t have a workspace yet') + '</b>' +
      '<span>' + (ownSpace ? 'Open it from your own list next time — no link needed.'
                : known ? 'This show is now in it. Open your workspace from your email' + (known.email ? ' (' + _esc(known.email) + ')' : '') + '.'
                : (_dotconfRoleOf(orch, link.participantDisplayID) === 'host' ? 'Hosting' : 'Producing') +
                  ' shows regularly? Create one — all your shows and calls in one place.') + '</span></div>' +
      '<button type="button" class="go">' + (ownSpace ? 'Add' : known ? 'Send me the link' : 'Create my workspace') + '</button>' +
      '<button type="button" class="x" aria-label="Not now">×</button>';
    var dismiss = () => { try { localStorage.setItem(DOTCONF_WS_OFF + conf.displayID, '1'); } catch (_) {} el.remove(); };
    el.querySelector('.x').onclick = dismiss;
    el.querySelector('.go').onclick = async (ev) => {
      var btn = ev.currentTarget;
      if (known) {
        btn.disabled = true;
        try {
          await _cfApi('POST /' + conf.displayID + '/crew/workspace/send?tenantId=' + _getTenantId(orch), {});
          btn.textContent = 'Sent ✓';
          el.querySelector('.tx span').textContent = 'Check your email' + (known.email ? ' (' + known.email + ')' : '') + ' for your workspace link.';
          _dotconfWsDone(conf.displayID);
          setTimeout(() => el.remove(), 6000);
        } catch (ex) {
          btn.disabled = false;
          if (typeof orch.showNotification === 'function') orch.showNotification('Could not send it — please try again.', 'warning');
        }
        return;
      }
      if (ownSpace) {
        btn.disabled = true;
        try {
          await _cfApi('POST /owner/link/add?tenantId=' + ownSpace, link);
          try { _dotconfSetCrewHome(conf.displayID, orch.getAppUrl([{ id: ownSpace }])); } catch (_) {}
          if (typeof orch.showNotification === 'function') orch.showNotification('Added to your workspace.');
          dismiss();
        } catch (ex) {
          if (/\b409\b/.test(String(ex && ex.message))) {
            try { _dotconfSetCrewHome(conf.displayID, orch.getAppUrl([{ id: ownSpace }])); } catch (_) {}
            if (typeof orch.showNotification === 'function') orch.showNotification('It’s already in your workspace.');
            dismiss();
          } else {
            btn.disabled = false;
            if (typeof orch.showNotification === 'function') orch.showNotification('Could not add it — please try again.', 'warning');
          }
        }
        return;
      }
      el.remove();
      _dotconfStartCrewWorkspace(orch, conf, link);
    };
    document.body.appendChild(el);
  }

  async function _dotconfStartCrewWorkspace(orch, conf, link) {
    try { sessionStorage.setItem(DOTCONF_PENDING_CREW, JSON.stringify(Object.assign({ name: conf.name || 'Show', at: Date.now() }, link))); } catch (_) {}
    var me = (conf.participants || []).find(p => p.displayID === link.participantDisplayID) || {};
    // Same as the platform's own "create your space": an empty root-level Add form.
    // (The show stays where it is if they cancel — we just reload it.)
    orch.data = { items: [] };
    orch.currentPath = [];
    orch.render();
    if (typeof orch.updateBreadcrumb === 'function') orch.updateBreadcrumb();
    await orch.openAddDialog(orch.currentApp.hierarchy[0]);
    var form = document.getElementById('add-form');
    if (!form) return;
    var fill = (name, v) => {
      var i = form.querySelector('[name="' + name + '"]');
      if (i && v && !i.value) { i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }
    };
    fill('name', me.name);
    fill('contactemail', me.contactemail || me.email);
    var cancel = Array.from(form.querySelectorAll('button')).find(b => b.type === 'button' && /cancel/i.test(b.textContent));
    if (cancel) cancel.addEventListener('click', () => {
      try { sessionStorage.removeItem(DOTCONF_PENDING_CREW); } catch (_) {}
      location.reload();
    });
  }

  // Their new list opened (depth 1, a raw UUID — i.e. their own space): add the show
  // they were on, by its crew link. Then _dotconfOwnerRegister pulls in the rest.
  function _dotconfConsumePendingCrew(orch) {
    if (!orch || orch.currentApp?.id !== 'conf' || orch.currentPath?.length !== 1) return;
    var raw = _dotconfListRaw(orch);
    if (!raw) return;
    var pend;
    try { pend = JSON.parse(sessionStorage.getItem(DOTCONF_PENDING_CREW) || 'null'); } catch (_) { pend = null; }
    if (!pend) return;
    try { sessionStorage.removeItem(DOTCONF_PENDING_CREW); } catch (_) {}
    if (Date.now() - (pend.at || 0) > 60 * 60 * 1000) return;   // stale
    var body = { tenantId: pend.tenantId, confDisplayID: pend.confDisplayID, participantDisplayID: pend.participantDisplayID, key: pend.key };
    _dotconfSetCrewHome(pend.confDisplayID, location.pathname + location.search);
    _cfApi('POST /owner/link/add?tenantId=' + raw, body).then(() => {
      _dotconfWsDone(pend.confDisplayID);
      if (typeof orch.showNotification === 'function') orch.showNotification('“' + pend.name + '” is in your workspace.');
      setTimeout(() => location.reload(), 1200);
    }).catch(e => {
      if (/\b409\b/.test(String(e && e.message))) { _dotconfWsDone(pend.confDisplayID); return; }   // already there (e.g. matched by email)
      console.warn('[dotconf] adding the show to the new workspace failed:', e);
      if (typeof orch.showNotification === 'function') orch.showNotification('Your workspace is ready. Use “Add a show by link” to add “' + pend.name + '”.', 'warning');
    });
  }

  function _dotconfRenderListBar(orchestrator, bar, items) {
    if (!bar) return false;
    var list = Array.isArray(items) ? items : [];
    var linked = list.filter(i => i && i.isLink).length;
    var own = list.length - linked;
    bar.innerHTML = '';
    bar.style.display = 'flex';
    bar.style.alignItems = 'center';
    bar.style.gap = '10px';
    bar.style.flexWrap = 'wrap';
    var left = document.createElement('div');
    left.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 260px;padding-left:6px;';
    var who = (orchestrator.currentPath[0] && orchestrator.currentPath[0].shortName) ||
              (orchestrator.data && orchestrator.data.items && orchestrator.data.items[0] && orchestrator.data.items[0].name) || '';
    _dotconfEnsureBarCss();
    if (_dotconfIsOwner(orchestrator)) _dotconfMarkListSeen(orchestrator);
    bar.classList.add('dotconf-cbar');
    var title = document.createElement('span');
    title.textContent = who || 'Your conferences';
    title.style.cssText = 'font-size:15px;font-weight:700;color:#495057;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;';
    var info = document.createElement('span');
    // Never lead with a zero: "0 conferences · 1 you're part of" read as "you have none".
    info.textContent = !own && !linked ? 'No conferences yet'
      : !linked ? own + (own === 1 ? ' conference' : ' conferences')
      : !own    ? linked + ' you help run'
      :           own + ' of your own · ' + linked + ' you help run';
    info.style.cssText = 'font-size:13px;color:#5c636a;white-space:nowrap;';
    left.append(title, info);
    bar.appendChild(left);
    var right = document.createElement('div');
    right.className = 'dotconf-cbar-actions';
    right.style.cssText = 'display:flex;align-items:center;gap:8px;margin-left:auto;';
    var add = _dotconfBuildAddShowByLinkButton(orchestrator);
    if (add) {
      add.textContent = '';
      add.innerHTML = _dotconfSvg('link') + '<span>Add by link</span>';
      add.title = 'Add a conference from a host or producer link you were sent';
      add.className = 'dotconf-pill';
      add.style.cssText = 'box-sizing:border-box;height:28px;display:inline-flex;align-items:center;gap:7px;padding:0 14px;border-radius:999px;border:1px solid #ced4da;background:#fff;color:#495057;font-size:13px;font-weight:600;cursor:pointer;';
      right.appendChild(add);
    }
    bar.appendChild(right);
    return true;
  }

  function _dotconfRenderContextBar(orchestrator, bar, confStatus, items) {
    if (orchestrator && orchestrator.currentApp && orchestrator.currentApp.id === 'conf' &&
        orchestrator.currentPath && orchestrator.currentPath.length === 1) {
      return _dotconfRenderListBar(orchestrator, bar, items);
    }
    var conf = _getCurrentDotConf(orchestrator);
    if (!bar || !conf) return false;
    _dotconfRejoinPrompt(orchestrator, conf, confStatus);
    _dotconfCrewWorkspaceStrip(orchestrator, conf);
    _dotconfApplyForkedKit(orchestrator, conf);
    var canRun = _dotconfCanRun(orchestrator);
    var inCall = orchestrator._dotconfCallLive === true;
    var live = confStatus === 'live' || inCall;
    var show = _dotconfIsShow(conf);
    var me = _cachedMyId || _getMyDotConfParticipantDisplayID(orchestrator);
    var people = (conf.participants || []).filter(p => !_dotconfIsProducerPid(orchestrator, p.displayID) || p.displayID === me);
    var here = (conf.participants || []).filter(p => DOTCONF_IN_CALL.includes(p.presenceState)).length;

    bar.innerHTML = '';
    bar.style.display = 'flex';
    bar.style.alignItems = 'center';
    bar.style.gap = '10px';
    bar.style.flexWrap = 'wrap';
    _dotconfEnsureBarCss();
    bar.classList.add('dotconf-cbar');

    // Left
    var left = document.createElement('div');
    left.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 260px;';
    var isOwnerHere = _dotconfIsOwner(orchestrator);
    var backHref = isOwnerHere && orchestrator.currentPath && orchestrator.currentPath[0] && _dotconfHasSeenList(orchestrator)
      ? orchestrator.getAppUrl(orchestrator.currentPath.slice(0, 1))
      : (!isOwnerHere && canRun ? _dotconfCrewHome(conf.displayID) : null);   // host / producer → THEIR workspace
    if (backHref) {
      var back = document.createElement('a');
      back.href = backHref;
      back.setAttribute('aria-label', isOwnerHere ? 'Back to your conferences' : 'Back to your workspace');
      back.title = isOwnerHere ? 'Back to your conferences' : 'Back to your workspace';
      back.innerHTML = _dotconfSvg('back', 18);
      back.style.cssText = 'width:30px;height:30px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;color:#495057;flex:none;';
      left.appendChild(back);
    }
    var name = document.createElement('span');
    name.textContent = conf.name || (show ? 'Show' : 'Call');
    name.style.cssText = 'font-size:15px;font-weight:700;color:#495057;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;';
    left.appendChild(name);
    var chip = document.createElement('span');
    chip.textContent = live ? 'LIVE' : show ? 'SHOW' : 'CALL';
    chip.style.cssText = 'flex:none;font-size:11px;font-weight:700;letter-spacing:.06em;border-radius:999px;padding:3px 8px;' +
      (live ? 'color:#fff;background:#e03131;' : show ? 'color:#5f3dc4;background:#f3f0ff;' : 'color:#1864ab;background:#e7f5ff;');
    chip.className = 'dotconf-mode-chip' + (live ? ' live' : '');
    if (live) chip.setAttribute('aria-label', 'Live');
    left.appendChild(chip);
    if (canRun) {
      var acc = _dotconfAccessOf(conf);
      var ac = document.createElement('button');
      ac.type = 'button';
      ac.innerHTML = _dcpIcon(acc === 'open' ? 'globe' : 'lock', 13) + '<span></span>';
      ac.querySelector('span').textContent = acc === 'open' ? 'Open' : 'Invite only';
      ac.className = 'dotconf-acc-chip';
      ac.title = acc === 'open' ? 'Anyone with the link can join — change' : 'Only people you add can join — change';
      ac.setAttribute('aria-label', ac.title);
      ac.style.cssText = 'flex:none;box-sizing:border-box;height:26px;display:inline-flex;align-items:center;gap:6px;padding:0 10px;border-radius:999px;font-size:12px;font-weight:700;cursor:pointer;' +
        (acc === 'open' ? 'border:1px solid #b2f2bb;background:#ebfbee;color:#2b8a3e;' : 'border:1px solid #ffd8a8;background:#fff4e6;color:#c2410c;');
      ac.onclick = () => _renderDotConfInviteModal(orchestrator);
      left.appendChild(ac);
    }
    var info = document.createElement('span');
    var role = _dotconfRoleOf(orchestrator, me);
    var bits = [live ? here + ' in the call' : people.length + (people.length === 1 ? ' person' : ' people')];
    if (canRun && show) bits.push('you’re the ' + role);
    else if (!canRun) {
      var host = (conf.participants || []).find(p => p.displayID === _getHostDisplayID(orchestrator));
      if (host && host.name) bits.unshift('hosted by ' + host.name);
    }
    info.textContent = bits.join(' · ');
    info.className = 'dotconf-cbar-info';
    info.dataset.short = live ? here + ' in' : '';   // phones: just the count while live, nothing otherwise
    info.style.cssText = 'font-size:13px;color:#5c636a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;';
    left.appendChild(info);
    bar.appendChild(left);

    // Right
    var right = document.createElement('div');
    right.className = 'dotconf-cbar-actions';
    right.style.cssText = 'display:flex;align-items:center;gap:8px;margin-left:auto;flex-wrap:wrap;justify-content:flex-end;';
    if (!inCall) {
      // The chip next to the name already says SHOW / CALL / LIVE, so the button is one word.
      var go = _dotconfPill(canRun && !live ? 'Start' : 'Join', 'phone', 'go');
      go.title = (canRun && !live ? 'Start the ' : 'Join the ') + (show ? 'show' : 'call');
      go.setAttribute('data-dotconf-join', '');
      if (orchestrator._dotconfJoining) { go.disabled = true; go.style.opacity = '0.5'; go.style.cursor = 'default'; }
      go.onclick = () => _startDotConfPreview(orchestrator);
      right.appendChild(go);
    } else if (canRun) {
      var layout = _dotconfBuildLayoutToggle(orchestrator);
      if (layout) right.appendChild(layout);
    } else {
      // Guests: Join turns into Leave once they're in (the call controls hide until you move the mouse).
      var lv = _dotconfPill('Leave', 'leave', 'leave');
      lv.title = 'Leave the ' + (show ? 'show' : 'call');
      lv.onclick = () => _confirmAndLeave(orchestrator);
      right.appendChild(lv);
    }
    if (canRun && _dotconfShouldShowInviteButton(orchestrator)) {
      var inv = _dotconfPill('Invite', 'mail');
      var wait = _dotconfWaitingCount(orchestrator);
      if (wait) {
        var bd = document.createElement('span');
        bd.textContent = String(wait);
        bd.setAttribute('aria-label', wait + (wait === 1 ? ' person' : ' people') + ' not invited yet');
        bd.style.cssText = 'min-width:18px;height:18px;box-sizing:border-box;padding:0 5px;border-radius:999px;background:#e8590c;color:#fff;font-size:11px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;';
        inv.appendChild(bd);
        inv.style.paddingRight = '10px';
      }
      inv.onclick = () => _renderDotConfInviteModal(orchestrator);
      right.appendChild(inv);
    }
    if (canRun) { var more = _dotconfBuildMoreButton(orchestrator, conf, live, show); more.classList.add('dotconf-cbar-more'); right.appendChild(more); }
    bar.appendChild(right);
    return true;
  }

  function _dotconfBuildMoreButton(orchestrator, conf, live, show) {
    var b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-label', 'More');
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    b.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"></circle><circle cx="12" cy="12" r="1.8"></circle><circle cx="19" cy="12" r="1.8"></circle></svg>';
    b.className = 'dotconf-pill dotconf-pill-round';
    b.style.cssText = 'box-sizing:border-box;width:28px;height:28px;border-radius:999px;border:1px solid #ced4da;background:#fff;color:#495057;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;';
    b.onclick = e => {
      e.stopPropagation();
      if (document.getElementById('dotconf-more-menu')) { closeMenu(); return; }
      var items = [];
      if (show) items.push(['brand', 'Brand kit', false, () => _dotconfOpenBrandKit(orchestrator)]);
      items.push(['link', 'Copy guest link', false, async () => {
        try { await navigator.clipboard.writeText(_dotconfGuestUrl(orchestrator)); if (typeof orchestrator.showNotification === 'function') orchestrator.showNotification('Guest link copied.'); }
        catch (_) { _showError('Could not copy the link.'); }
      }]);
      if (live) items.push(['end', 'End call for everyone', true, () => _dotconfConfirmEndCall(orchestrator)]);
      var m = document.createElement('div');
      m.id = 'dotconf-more-menu';
      m.setAttribute('role', 'menu');
      m.style.cssText = 'position:fixed;z-index:1500;min-width:220px;background:#fff;border:1px solid #dee2e6;border-radius:12px;box-shadow:0 12px 32px rgba(33,37,41,0.16);padding:6px;display:flex;flex-direction:column;gap:2px;';
      items.forEach(([icon, label, danger, fn], i) => {
        if (danger && i > 0) { var hr = document.createElement('div'); hr.style.cssText = 'height:1px;background:#f1f3f5;margin:4px 6px;'; m.appendChild(hr); }
        var it = document.createElement('button');
        it.type = 'button';
        it.setAttribute('role', 'menuitem');
        it.innerHTML = _dotconfSvg(icon, 16) + '<span></span>';
        it.querySelector('span').textContent = label;
        it.style.cssText = 'display:flex;align-items:center;gap:10px;height:40px;padding:0 10px;border:none;border-radius:8px;background:#fff;font-size:13px;text-align:left;cursor:pointer;' +
          (danger ? 'color:#c92a2a;font-weight:600;' : 'color:#343a40;');
        it.onmouseenter = () => { it.style.background = danger ? '#fff5f5' : '#f8f9fa'; };
        it.onmouseleave = () => { it.style.background = '#fff'; };
        it.onclick = () => { closeMenu(); fn(); };
        m.appendChild(it);
      });
      document.body.appendChild(m);
      var r = b.getBoundingClientRect();
      m.style.top = (r.bottom + 6) + 'px';
      m.style.left = Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth)) + 'px';
      b.setAttribute('aria-expanded', 'true');
      m.querySelector('button').focus();
      setTimeout(() => { document.addEventListener('pointerdown', outside); document.addEventListener('keydown', onKey); }, 0);
    };
    function outside(e) { var m = document.getElementById('dotconf-more-menu'); if (m && !m.contains(e.target) && e.target !== b) closeMenu(); }
    function onKey(e) { if (e.key === 'Escape') { closeMenu(); b.focus(); } }
    function closeMenu() {
      document.getElementById('dotconf-more-menu')?.remove();
      b.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', onKey);
    }
    return b;
  }

  // ── Edit participant (from their dot) ─────────────────────────────────────────
  // Name, title, email, phone and — in a show — their role. Hosts and producers
  // also get "Make a new link" (the old one stops working).
  // p = null → Add (same form). onImportCsv: opens the platform's own Add dialog (CSV import).
  function _dotconfOpenEditParticipant(orchestrator, p, onImportCsv) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    var adding = !p;
    p = p || { displayID: null, name: '', title: '', contactemail: '', contactphone: '' };
    var show = _dotconfIsShow(conf);
    var role = adding ? 'guest' : _dotconfRoleOf(orchestrator, p.displayID);
    document.getElementById('dotconf-edit-modal')?.remove();
    var ov = document.createElement('div');
    ov.id = 'dotconf-edit-modal';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);z-index:2000;display:flex;align-items:center;justify-content:center;padding:16px;';
    var input = 'height:38px;border:1px solid #ced4da;border-radius:8px;padding:0 10px;font-size:14px;min-width:0;box-sizing:border-box;width:100%;';
    var lab = 'display:flex;flex-direction:column;gap:5px;font-size:13px;color:#495057;min-width:0;';
    ov.innerHTML =
      '<form role="dialog" aria-modal="true" aria-labelledby="dce-title" style="width:100%;max-width:480px;background:#fff;border-radius:16px;box-shadow:0 20px 50px rgba(0,0,0,0.28);padding:22px 24px;box-sizing:border-box;display:flex;flex-direction:column;gap:14px;color:#2d3436;">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
          '<h2 id="dce-title" style="margin:0;font-size:18px;font-weight:700;color:#212529;">' + (adding ? 'Add participant' : 'Edit participant') + '</h2>' +
          (adding && onImportCsv ? '<button type="button" class="csv" style="height:30px;padding:0 10px;border-radius:8px;border:1px solid #d0bfff;background:#fff;color:#6741d9;font-size:12px;font-weight:600;cursor:pointer;">Import CSV…</button>' : '') +
        '</div>' +
        '<label style="' + lab + '">Name<input name="name" type="text" required maxlength="60" style="' + input + '"></label>' +
        '<label style="' + lab + '">Title (optional)<input name="title" type="text" maxlength="80" placeholder="e.g. Governor General" style="' + input + '"></label>' +
        '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;">' +
          '<label style="' + lab + '">Email<input name="contactemail" type="email" maxlength="254" style="' + input + '"></label>' +
          '<label style="' + lab + '">Phone (optional)<input name="contactphone" type="tel" maxlength="40" style="' + input + '"></label>' +
        '</div>' +
        (show ?
        '<fieldset style="border:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;">' +
          '<legend style="font-size:13px;color:#495057;padding:0;margin-bottom:6px;">Role</legend>' +
          '<div class="roles" role="radiogroup" aria-label="Role" style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:3px;border-radius:10px;background:#f1f3f5;"></div>' +
          '<p class="help" style="margin:0;font-size:12px;color:#5c636a;line-height:1.45;"></p>' +
          '<button type="button" class="rotate" style="align-self:flex-start;height:30px;padding:0 10px;border-radius:8px;border:1px solid #ced4da;background:#fff;color:#495057;font-size:12px;font-weight:600;cursor:pointer;">Make a new link</button>' +
        '</fieldset>' : '') +
        '<div class="err" role="alert" style="font-size:12px;color:#e03131;min-height:0;"></div>' +
        '<div style="display:flex;gap:10px;">' +
          '<button type="submit" class="save" style="height:40px;padding:0 18px;border-radius:8px;border:none;background:#4c6ef5;color:#fff;font-size:14px;font-weight:700;cursor:pointer;">' + (adding ? 'Add participant' : 'Save') + '</button>' +
          '<button type="button" class="no" style="height:40px;padding:0 18px;border-radius:8px;border:none;background:#e9ecef;color:#343a40;font-size:14px;font-weight:600;cursor:pointer;">Cancel</button>' +
        '</div>' +
      '</form>';
    var form = ov.querySelector('form'), err = ov.querySelector('.err');
    form.name.value = p.name || '';
    form.title.value = p.title || '';
    form.contactemail.value = p.contactemail || '';
    form.contactphone.value = p.contactphone || '';
    var HELP = {
      guest: 'Joins with the shared guest link. Can be put on stage.',
      host: 'On camera and runs the show: stage, presentation, recording, brand kit. Gets their own link.',
      producer: 'Off camera, mic only. Runs the show from behind the scenes and sends cue cards. Gets their own link.'
    };
    var chosen = role;
    function paintRoles() {
      if (!show) return;
      var box = ov.querySelector('.roles');
      box.innerHTML = '';
      [['guest', 'Guest'], ['host', 'Host'], ['producer', 'Producer']].forEach(([v, l]) => {
        var b = document.createElement('button');
        b.type = 'button'; b.textContent = l;
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', v === chosen ? 'true' : 'false');
        b.style.cssText = 'height:34px;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;' +
          (v === chosen ? 'background:#fff;color:#212529;box-shadow:0 1px 3px rgba(0,0,0,.14);' : 'background:transparent;color:#5c636a;');
        b.onclick = () => { chosen = v; paintRoles(); };
        box.appendChild(b);
      });
      ov.querySelector('.help').textContent = HELP[chosen];
      // A new link only makes sense for someone who already has one
      ov.querySelector('.rotate').hidden = chosen === 'guest' || role === 'guest';
    }
    paintRoles();

    if (show) {
      var rot = ov.querySelector('.rotate');
      rot.onclick = async () => {
        if (!rot.dataset.armed) {
          rot.dataset.armed = '1';
          rot.textContent = 'Make a new link — the old one stops working. Sure?';
          rot.style.borderColor = '#ffa8a8'; rot.style.background = '#fff5f5'; rot.style.color = '#c92a2a';
          return;
        }
        rot.disabled = true;
        try {
          await _dotconfCrewKey(orchestrator, p.displayID, role, { rotate: true, link: true });
          rot.textContent = 'New link made — send it from Invite';
          rot.style.borderColor = '#b2f2bb'; rot.style.background = '#ebfbee'; rot.style.color = '#2b8a3e';
        } catch (e) {
          console.error('[dotconf] new link failed:', e);
          rot.disabled = false; err.textContent = 'Could not make a new link.';
        }
      };
    }

    var close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    var onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    ov.querySelector('.no').onclick = close;
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    if (ov.querySelector('.csv')) ov.querySelector('.csv').onclick = () => { close(); onImportCsv(); };

    if (adding) {
      // Through the server for everyone (owner or host / producer): the role is set in the same step.
      form.onsubmit = async e => {
        e.preventDefault();
        var body = {
          name: form.name.value.trim(), title: form.title.value.trim(),
          contactemail: form.contactemail.value.trim(), contactphone: form.contactphone.value.trim(),
          role: show ? chosen : 'guest'
        };
        if (body.name.length < 2) { err.textContent = 'Please enter a name.'; form.name.focus(); return; }
        var save = ov.querySelector('.save');
        save.disabled = true; save.textContent = 'Adding…'; err.textContent = '';
        try {
          var row = await _cfApi('POST /' + conf.displayID + '/participant/add?tenantId=' + _getTenantId(orchestrator), body);
          if (!conf.participants) conf.participants = [];
          if (!conf.participants.some(x => x.displayID === row.displayID)) conf.participants.push(row);
          if (body.role !== 'guest') { _crewRoles[row.displayID] = body.role; _dotconfApplyRoles(orchestrator); }
          close();
          orchestrator.render();
          if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
          if (typeof orchestrator.showNotification === 'function') orchestrator.showNotification(body.name + ' added.');
        } catch (ex) {
          console.error('[dotconf] add participant failed:', ex);
          err.textContent = 'Could not add — please try again.';
          save.disabled = false; save.textContent = 'Add participant';
        }
      };
      document.body.appendChild(ov);
      form.name.focus();
      return;
    }

    form.onsubmit = async e => {
      e.preventDefault();
      var body = {
        participantDisplayID: p.displayID,
        name: form.name.value.trim(), title: form.title.value.trim(),
        contactemail: form.contactemail.value.trim(), contactphone: form.contactphone.value.trim()
      };
      if (body.name.length < 2) { err.textContent = 'Please enter a name.'; form.name.focus(); return; }
      var save = ov.querySelector('.save');
      save.disabled = true; save.textContent = 'Saving…'; err.textContent = '';
      try {
        await _cfApi('POST /' + conf.displayID + '/participant/update?tenantId=' + _getTenantId(orchestrator), body);
        Object.assign(p, { name: body.name, title: body.title, contactemail: body.contactemail, contactphone: body.contactphone });
        if (show && chosen !== role) await _dotconfCrewKey(orchestrator, p.displayID, chosen, { link: false });
        close();
        orchestrator.render();
        if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
      } catch (ex) {
        console.error('[dotconf] edit participant failed:', ex);
        err.textContent = 'Could not save — please try again.';
        save.disabled = false; save.textContent = 'Save';
      }
    };
    document.body.appendChild(ov);
    form.name.focus();
  }

  function _dotconfCardButton(label, danger, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText = 'flex:1;padding:6px 10px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;' +
      (danger ? 'border:1px solid #ffc9c9;background:#fff5f5;color:#e03131;'
              : 'border:1px solid #dfe6e9;background:#fff;color:#2d3436;');
    b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
    return b;
  }

  function _dotconfPositionCard(card, dot) {
    var r = dot.getBoundingClientRect();
    var cw = card.offsetWidth, ch = card.offsetHeight, pad = 8;
    var left = r.right + 10;
    if (left + cw > window.innerWidth - pad) left = r.left - cw - 10;
    left = Math.max(pad, Math.min(window.innerWidth - cw - pad, left));
    var top = r.top + r.height / 2 - ch / 2;
    top = Math.max(pad, Math.min(window.innerHeight - ch - pad, top));
    card.style.left = left + 'px';
    card.style.top  = top + 'px';
  }

  function _dotconfScheduleHide() {
    clearTimeout(_hoverHideTimer);
    _hoverHideTimer = setTimeout(_dotconfHideCard, 200); // time to move the pointer into the card
  }

  function _dotconfOutsideTap(e) {
    if (_hoverCardEl && !_hoverCardEl.contains(e.target)) _dotconfHideCard();
  }

  function _dotconfHideCard() {
    clearTimeout(_hoverHideTimer);
    document.removeEventListener('pointerdown', _dotconfOutsideTap);
    if (_hoverCardEl) { _hoverCardEl.remove(); _hoverCardEl = null; _hoverCardPid = null; }
  }

  function _dotconfRefreshCard(orchestrator, pid) {
    if (!_hoverCardEl || _hoverCardPid !== pid) return;
    var dot = _getDotElement(pid);
    if (dot && dot.matches(':hover')) _dotconfShowCard(orchestrator, dot, pid);
  }

  // ── Video tiles: name label + host actions ────────────────────────────────────

  function _dotconfEnsureTileLabel(tileEl, pid, orchestrator) {
    var label = tileEl.querySelector('.dotconf-tile-name');
    if (!label) {
      label = document.createElement('div');
      label.className = 'dotconf-tile-name';
      tileEl.appendChild(label);
    }
    var isFeedDot = tileEl.dataset.tier === 'feedDot';
    label.style.cssText = 'position:absolute;bottom:6px;z-index:2;max-width:calc(100% - 12px);padding:2px 8px;border-radius:10px;background:rgba(0,0,0,0.55);color:#fff;font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;' +
      (isFeedDot ? 'left:50%;transform:translateX(-50%);' : 'left:6px;');
    label.dataset.pid  = pid;
    label.dataset.name = _dotconfNameOf(orchestrator, pid) +
      (pid === _getMyDotConfParticipantDisplayID(orchestrator) ? ' (You)' : '');
    _dotconfPaintLabel(label);
  }

  function _dotconfPaintLabel(label) {
    var m = _mediaState[label.dataset.pid] || {};
    label.textContent = (m.micMuted ? '🔇 ' : '') + label.dataset.name;
  }

  function _dotconfRefreshTileLabel(pid) {
    if (!pid) return;
    var tile = _getDotElement(pid);
    var label = tile && tile.querySelector('.dotconf-tile-name');
    if (label) _dotconfPaintLabel(label);
  }

  function _dotconfShowTileActions(orchestrator, tile, pid) {
    if (!_dotconfCanRun(orchestrator)) return;
    if (pid === _getMyDotConfParticipantDisplayID(orchestrator)) return;
    var conf = _getCurrentDotConf(orchestrator);
    var p = (conf?.participants || []).find(x => x.displayID === pid);
    if (!p || p.isHost || tile.querySelector('.dotconf-tile-actions')) return;

    // Place the buttons where the shape has room. A round bubble clips its
    // corners, so top-right would be cut off: centre them near the top instead.
    // Too small for two buttons inside → use the hover card (it has Pin/Remove too).
    var w = tile.offsetWidth, h = tile.offsetHeight, shorter = Math.min(w, h);
    if (shorter < 76) { _dotconfShowCard(orchestrator, tile, pid); return; }
    var radius = parseFloat(tile.style.borderRadius) || 0;
    var isRound = radius >= shorter * 0.4;

    var box = document.createElement('div');
    box.className = 'dotconf-tile-actions';
    box.style.cssText = 'position:absolute;z-index:3;display:flex;gap:4px;' + (isRound
      ? 'top:' + Math.max(6, Math.round(shorter * 0.08)) + 'px;left:50%;transform:translateX(-50%);'
      : 'top:8px;right:8px;');
    box.appendChild(_dotconfTileIconBtn('Pin ' + (p.name || ''),
      '<path d="M12 17v5"/><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z"/>',
      () => _dotconfPinParticipant(orchestrator, pid)));
    box.appendChild(_dotconfTileIconBtn('Remove ' + (p.name || ''),
      '<path d="M18 6 6 18M6 6l12 12"/>',
      () => _dotconfConfirmRemove(orchestrator, p)));
    tile.appendChild(box);

    if (!tile.dataset.dotconfActionsOut) {
      tile.dataset.dotconfActionsOut = '1';
      tile.addEventListener('mouseleave', () => tile.querySelector('.dotconf-tile-actions')?.remove());
    }
  }

  function _dotconfTileIconBtn(label, paths, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
    b.style.cssText = 'width:26px;height:26px;border-radius:50%;border:none;background:rgba(0,0,0,0.55);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;';
    b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
    return b;
  }

  // ── Remove participant ────────────────────────────────────────────────────────

  function _dotconfConfirmRemove(orchestrator, p) {
    if (document.getElementById('dotconf-remove-confirm')) return;
    var inCall = DOTCONF_IN_CALL.includes(p.presenceState);

    var overlay = document.createElement('div');
    overlay.id = 'dotconf-remove-confirm';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:2000;padding:16px;';
    var dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.style.cssText = 'background:#fff;border-radius:12px;padding:24px;width:100%;max-width:300px;text-align:center;box-shadow:0 8px 24px rgba(0,0,0,0.25);';

    var title = document.createElement('div');
    title.textContent = 'Remove ' + (p.name || 'this participant') + '?';
    title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:8px;color:#1a1a1a;';
    var sub = document.createElement('div');
    sub.textContent = inCall
      ? "They'll be disconnected from the call and removed from this conference."
      : "They'll be removed from this conference and won't be able to join with this link.";
    sub.style.cssText = 'font-size:13px;color:#636e72;margin-bottom:20px;line-height:1.4;';

    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;';
    var close = () => overlay.remove();
    var cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'flex:1;padding:10px 0;border-radius:8px;border:1px solid #ddd;background:#fff;color:#333;cursor:pointer;font-size:14px;';
    cancel.onclick = close;
    var go = document.createElement('button');
    go.textContent = 'Remove';
    go.style.cssText = 'flex:1;padding:10px 0;border-radius:8px;border:none;background:#e03131;color:#fff;cursor:pointer;font-size:14px;font-weight:600;';
    go.onclick = async () => {
      go.disabled = true;
      try {
        var conf = _getCurrentDotConf(orchestrator);
        await _cfApi('POST /' + conf.displayID + '/participant/remove?tenantId=' + _getTenantId(orchestrator),
          { participantDisplayID: p.displayID });
        close();
        _dotconfHandleRemoved(orchestrator, p.displayID); // SSE echo will also arrive; handler is idempotent
      } catch (e) {
        console.error('[dotconf] remove participant failed:', e);
        _showError('Could not remove participant — please try again.');
        go.disabled = false;
      }
    };
    row.append(cancel, go);
    dialog.append(title, sub, row);
    overlay.appendChild(dialog);
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
  }

  function _dotconfHandleRemoved(orchestrator, pid) {
    var conf = _getCurrentDotConf(orchestrator);
    var isMe = pid === _getMyDotConfParticipantDisplayID(orchestrator);

    if (conf && Array.isArray(conf.participants)) {
      var i = conf.participants.findIndex(p => p.displayID === pid);
      if (i !== -1) conf.participants.splice(i, 1);
    }
    delete _roster[pid];
    delete _mediaState[pid];
    if (_hoverCardPid === pid) _dotconfHideCard();
    var dot = _getDotElement(pid);
    if (dot) { dot.remove(); _dotElCache.delete(pid); }

    if (isMe) {
      if (orchestrator._dotconfCallLive) _leaveDotConf(orchestrator);
      try {
        var contexts = JSON.parse(localStorage.getItem('savedContexts') || '{}');
        delete contexts['dotconf_participant_' + (conf && conf.displayID)];
        localStorage.setItem('savedContexts', JSON.stringify(contexts));
      } catch (_) {}
      if (typeof orchestrator.showNotification === 'function') {
        orchestrator.showNotification('The host removed you from this conference.');
      }
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // Live preview for people viewing the page before joining: each person in the
  // call uploads a tiny frame every 30s; viewers see it blurred under TV static.
  // ─────────────────────────────────────────────────────────────────────────────

  var SNAP_UPLOAD_MS     = 30000;
  var SNAP_W = 96, SNAP_H = 54;            // privacy by resolution — can't be sharpened back
  var _snapUploadTimer   = null;
  var _snapInputHandler = null; // pointerdown listener that captures a snapshot during user input
  var _lastSnapAt = 0;          // time of the last successful capture, for the 25 s cap
  var _pendingSnap = null;      // frame captured in the Join click, uploaded once the call is live
  var _snapCanvas        = null;
  var _snapVideoEl       = null;
  var _previewSnaps      = {};             // participantDisplayID → object URL
  var _previewFetchedAt  = {};

  // ── Upload side (people in the call) ──────────────────────────────────────────

  function _dotconfStartSnapshotUploads(orchestrator) {
    _dotconfStopSnapshotUploads();
    if (_pendingSnap) {
      _dotconfUploadSnapshot(orchestrator, _pendingSnap);
      _pendingSnap = null;
    } else {
      setTimeout(() => _dotconfUploadSnapshot(orchestrator), 1500);
    }
    // Timer works in most browsers; strict canvas protection blocks it, so also capture on clicks.
    _snapUploadTimer = setInterval(() => _dotconfUploadSnapshot(orchestrator), SNAP_UPLOAD_MS);
    _snapInputHandler = () => {
      if (Date.now() - _lastSnapAt > 25000) _dotconfUploadSnapshot(orchestrator);
    };
    document.addEventListener('pointerdown', _snapInputHandler, true);
  }

  function _dotconfStopSnapshotUploads() {
    clearInterval(_snapUploadTimer);
    _snapUploadTimer = null;
    if (_snapVideoEl) { _snapVideoEl.srcObject = null; _snapVideoEl.remove(); _snapVideoEl = null; }
    if (_snapInputHandler) { document.removeEventListener('pointerdown', _snapInputHandler, true); _snapInputHandler = null; }
  }

  function _dotconfSnapVideo() {
    if (!_snapVideoEl) {
      _snapVideoEl = document.createElement('video');
      _snapVideoEl.muted = true;
      _snapVideoEl.playsInline = true;
      _snapVideoEl.autoplay = true;
      _snapVideoEl.style.cssText = 'position:fixed;left:-9999px;width:1px;height:1px;';
      document.body.appendChild(_snapVideoEl); // attached, so every browser keeps decoding frames
    }
    if (_snapVideoEl.srcObject !== _localStream) {
      _snapVideoEl.srcObject = _localStream;
      _snapVideoEl.play().catch(() => {});
    }
    return _snapVideoEl;
  }

  var _pendingSnap = null; // captured during the Join click, uploaded once the call is up

  // Returns a JPEG data URL, or null if the frame isn't ready or the canvas read was blocked.
  function _dotconfCaptureFrame(videoEl) {
    if (!videoEl || videoEl.readyState < 2) return null;
    if (!_snapCanvas) {
      _snapCanvas = document.createElement('canvas');
      _snapCanvas.width = SNAP_W;
      _snapCanvas.height = SNAP_H;
    }
    try {
      _snapCanvas.getContext('2d').drawImage(videoEl, 0, 0, SNAP_W, SNAP_H);
      var data = _snapCanvas.toDataURL('image/jpeg', 0.6);
      return data && data.length >= 1500 ? data : null; // a blocked/blank canvas encodes to a tiny uniform JPEG
    } catch (e) {
      return null;
    }
  }

  function _dotconfUploadSnapshot(orchestrator, preCaptured) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_mySessionId || !orchestrator._dotconfCallLive) return;
    var url   = 'POST /' + conf.displayID + '/participant/snapshot?tenantId=' + _getTenantId(orchestrator);
    var track = _localStream && _localStream.getVideoTracks()[0];

    if (_cameraOff || !track || track.readyState !== 'live') {
      _cfApi(url, { sessionId: _mySessionId, clear: true }).catch(() => {});
      return;
    }
    var data = preCaptured || _dotconfCaptureFrame(_dotconfSnapVideo());
    if (!data) return;
    _lastSnapAt = Date.now();
    _cfApi(url, { sessionId: _mySessionId, image: data })
      .catch(e => console.warn('[dotconf] snapshot upload failed:', e));
  }

  // ── Viewer side (on the page, not in the call) ───────────────────────────────

  function _dotconfIsViewer(orchestrator) {
    if (orchestrator._dotconfCallLive) return false;
    return _dotconfCanRun(orchestrator) ||
      (typeof orchestrator.dotconfIsIdentified === 'function' && orchestrator.dotconfIsIdentified(orchestrator));
  }

  async function _dotconfFetchSnapshot(orchestrator, pid) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    _previewFetchedAt[pid] = Date.now();
    var myId = _getMyDotConfParticipantDisplayID(orchestrator);
    var qs = 'tenantId=' + encodeURIComponent(_getTenantId(orchestrator)) +
             (myId ? '&viewer=' + encodeURIComponent(myId) : '');
    try {
      var resp = await fetch('/newauth/api/conf/' + conf.displayID + '/participant/' + pid + '/snapshot?' + qs,
                             { credentials: 'same-origin', cache: 'no-store' });
      if (resp.status === 404) { _dotconfDropSnapshot(pid); _dotconfRenderPreviews(orchestrator); return; }
      if (!resp.ok) return;
      var blob = await resp.blob();
      if (_previewSnaps[pid]) URL.revokeObjectURL(_previewSnaps[pid]);
      _previewSnaps[pid] = URL.createObjectURL(blob);
      _dotconfRenderPreviews(orchestrator);
    } catch (e) {
      console.warn('[dotconf] snapshot fetch failed for', pid, e);
    }
  }

  function _dotconfDropSnapshot(pid) {
    if (_previewSnaps[pid]) URL.revokeObjectURL(_previewSnaps[pid]);
    delete _previewSnaps[pid];
  }

  function _dotconfRenderPreviews(orchestrator) {
    if (orchestrator._dotconfCallLive || !_dotconfIsViewer(orchestrator)) { _dotconfClearAllPreviews(); return; }
    _dotconfEnsureTvStyle();
    var conf   = _getCurrentDotConf(orchestrator);
    var canvas = document.getElementById('canvas-area');
    if (!conf || !canvas) return;

    var viewer  = _dotconfIsViewer(orchestrator);
    var myId    = _getMyDotConfParticipantDisplayID(orchestrator);
    var hostId  = _getHostDisplayID(orchestrator);
    var shorter = Math.min(canvas.offsetWidth || 800, canvas.offsetHeight || 600);
    
    function _dotconfPlaceAt(dot, w, h, cx, cy) {
      dot.style.width  = w + 'px';
      dot.style.height = h + 'px';
      dot.style.left   = (cx - w / 2) + 'px';
      dot.style.top    = (cy - h / 2) + 'px';
    }

    (conf.participants || []).forEach(p => {
      var dot = _getDotElement(p.displayID);
      if (!dot) return;
      var live = p.presenceState === 'live' || p.presenceState === 'audio_only';
      if (!viewer || !live || p.displayID === myId) { _dotconfClearPreview(dot); return; }

      // First look (page load, or just left the call): fetch, throttled.
      if (!_previewSnaps[p.displayID] && Date.now() - (_previewFetchedAt[p.displayID] || 0) > 25000) {
        _dotconfFetchSnapshot(orchestrator, p.displayID);
      }

      var isHost = p.displayID === hostId;
      var w = Math.round(shorter * (isHost ? 0.42 : 0.13));
      var h = isHost ? Math.round(w * 9 / 16) : w;
      if (isHost) _dotconfPlaceAt(dot, w, h, canvas.offsetWidth / 2, canvas.offsetHeight / 2);
      else        _dotconfResizeKeepCenter(dot, w, h);

      dot.classList.add('dotconf-preview');
      dot.style.setProperty('border-radius', isHost ? '14px' : '50%', 'important');
      dot.style.setProperty('background', '#1e272e', 'important');
      dot.style.setProperty('border', 'none', 'important');
      dot.style.setProperty('opacity', '0.92', 'important');
      dot.style.setProperty('color', '#fff', 'important');
      dot.style.removeProperty('filter');
      dot.querySelectorAll('.dot-label span').forEach(s => s.style.setProperty('color', '#fff', 'important'));

      var tv = dot.querySelector(':scope > .dotconf-tv');
      if (!tv) {
        tv = document.createElement('div');
        tv.className = 'dotconf-tv';
        tv.innerHTML = '<div class="dotconf-tv-img"></div><div class="dotconf-tv-noise"></div><div class="dotconf-tv-lines"></div>';
        dot.insertBefore(tv, dot.firstChild);
      }
      var src = _previewSnaps[p.displayID];
      tv.querySelector('.dotconf-tv-img').style.backgroundImage = src ? 'url(' + src + ')' : 'none';
      tv.classList.toggle('dotconf-tv-nosignal', !src || p.presenceState === 'audio_only');
    });
  }

  function _dotconfResizeKeepCenter(dot, w, h) {
    var cw = parseFloat(dot.style.width)  || dot.offsetWidth;
    var ch = parseFloat(dot.style.height) || dot.offsetHeight;
    if (Math.abs(cw - w) < 1 && Math.abs(ch - h) < 1) return;
    var left = parseFloat(dot.style.left) || 0;
    var top  = parseFloat(dot.style.top)  || 0;
    dot.style.width  = w + 'px';
    dot.style.height = h + 'px';
    dot.style.left   = (left + cw / 2 - w / 2) + 'px';
    dot.style.top    = (top  + ch / 2 - h / 2) + 'px';
  }

  function _dotconfClearPreview(dot) {
    if (!dot.classList.contains('dotconf-preview')) return;
    dot.classList.remove('dotconf-preview');
    dot.querySelector(':scope > .dotconf-tv')?.remove();
    ['width', 'height', 'left', 'top', 'border-radius', 'background',
     'border', 'opacity', 'color', 'filter'].forEach(p => dot.style.removeProperty(p));
    dot.querySelectorAll('.dot-label span').forEach(s => s.style.removeProperty('color'));
  }

  function _dotconfClearAllPreviews() {
    document.querySelectorAll('.dotconf-preview').forEach(_dotconfClearPreview);
  }


  // ── The "weak broadcast" look — pure CSS; static drawn with an SVG noise filter ─

  function _dotconfEnsureTvStyle() {
    if (document.getElementById('dotconf-tv-style')) return;
    var noise = "data:image/svg+xml;utf8," + encodeURIComponent(
      "<svg xmlns='http://www.w3.org/2000/svg' width='180' height='180'>" +
      "<filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.95' numOctaves='2' stitchTiles='stitch'/>" +
      "<feColorMatrix type='saturate' values='0'/></filter>" +
      "<rect width='100%' height='100%' filter='url(#n)'/></svg>");

    var st = document.createElement('style');
    st.id = 'dotconf-tv-style';
    st.textContent = `
      .dotconf-tv { position:absolute; inset:0; border-radius:inherit; overflow:hidden; z-index:0; pointer-events:none; background:#1e272e; }
      .dotconf-preview .dot-label { position:relative; z-index:1; text-shadow:0 1px 3px rgba(0,0,0,0.8); }
      .dotconf-tv-img { position:absolute; inset:-14px; background-size:cover; background-position:center;
        filter:blur(7px) grayscale(35%) brightness(0.85); animation:dotconf-tv-jitter 6s steps(1) infinite; }
      .dotconf-tv-noise { position:absolute; inset:-50%; background-image:url("${noise}"); opacity:0.32;
        mix-blend-mode:screen; animation:dotconf-tv-snow 0.45s steps(1) infinite; }
      .dotconf-tv-nosignal .dotconf-tv-noise { opacity:0.6; }
      .dotconf-tv-lines { position:absolute; inset:0; opacity: 0.35;
        background:repeating-linear-gradient(0deg, rgba(0,0,0,0.22) 0 1px, transparent 1px 3px);
        animation:dotconf-tv-roll 7s linear infinite; }
      .dotconf-preview { animation:dotconf-live-pulse 2.4s ease-in-out infinite; }
      @keyframes dotconf-tv-snow {
        0% { transform:translate(0,0); }        20% { transform:translate(-10%,6%); }
        40% { transform:translate(6%,-10%); }   60% { transform:translate(-6%,-4%); }
        80% { transform:translate(10%,8%); } }
      @keyframes dotconf-tv-jitter {
        0%, 95%, 100% { transform:translateX(0); }  96% { transform:translateX(-4px); }  97% { transform:translateX(3px); } }
      @keyframes dotconf-tv-roll {
        0%, 90%, 100% { transform:translateY(0); }  93% { transform:translateY(-3px); }  96% { transform:translateY(2px); } }
      @keyframes dotconf-live-pulse {
        0%, 100% { box-shadow:0 0 0 2px rgba(0,184,148,0.55); }  50% { box-shadow:0 0 0 7px rgba(0,184,148,0.12); } }
      @media (prefers-reduced-motion: reduce) {
        .dotconf-tv-img, .dotconf-tv-noise, .dotconf-tv-lines, .dotconf-preview { animation:none !important; } }
    `;
    document.head.appendChild(st);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Continuous audio-level sizing + morph
  //
  // Called on a 200ms interval while in-call.
  // Updates each participant's dot size based on smoothed audioLevel,
  // morphs to rect when above MORPH_THRESHOLD, back to dot below MORPH_HYSTERESIS.
  // Runs _repelPositions after size changes to keep dots from overlapping.
  // ─────────────────────────────────────────────────────────────────────────────


  function _startContinuousLayout(orchestrator) {
    if (_layoutInterval) return;
    _layoutInterval = setInterval(() => _tickLayout(orchestrator), 200);
  }

  function _stopContinuousLayout() {
    if (_layoutInterval) { clearInterval(_layoutInterval); _layoutInterval = null; }
  }

  let _maxSizeDelta = 0; // largest size change in last tick — drives repulsion gate

  // Slot holder state — displayID → timestamp when they last exceeded NOISE_FLOOR
  var _slotLastActive = {};
  
  var _hostDisplayLevel  = 0;    // eased level actually used for sizing
  var _hostLastPeakTime  = 0;    // last time we saw a rising level

  // Confirmation state — tracks how long a participant has been above NOISE_FLOOR
  // before we commit to a tier promotion.
  //
  // _speakingStarted: when they first crossed NOISE_FLOOR in this utterance
  // _speakingConfirmed: when they crossed CONFIRM_MS — morph is now allowed
  //
  // Upward transitions (presence→feedDot, feedDot→rect) require CONFIRM_MS.
  // Downward transitions (rect→feedDot, feedDot→presence) use STICKY_MS as before.
  var _speakingStarted   = {}; // displayID → timestamp of utterance start
  var _speakingConfirmed = {}; // displayID → timestamp of confirmation





  // ── Rank score — used to sort participants for slot allocation ──────────────
  // Confirmed speakers rank highest, then sticky holders, then by raw level.
  function _rankScore(displayID, level, now) {
    if (_speakingConfirmed[displayID]) {
      return level + 1.0; // confirmed — top of ranking
    }
    var lastActive = _slotLastActive[displayID] || 0;
    var dot        = _getDotElement(displayID);
    var wasActive  = (now - lastActive) < STICKY_MS && dot?.dataset.tier !== 'presence';
    if (wasActive) {
      return level + 0.5; // sticky — middle tier
    }
    return level;          // unconfirmed — ranked by raw level only
  }

  // ── Pulse animation during confirmation window ────────────────────────────
  // Shows a growing ring shadow on the dot as confirmation builds.
  // progress: 0 (just started) → 1 (about to confirm)
  function _pulseConfirming(dot, displayID, baseSize, progress, level) {
    // Ring grows from 0 to 16px spread as progress increases
    var ringSpread = Math.round(progress * 16);
    var ringAlpha  = (0.2 + progress * 0.4).toFixed(2);
    var ringColor  = `rgba(0, 184, 148, ${ringAlpha})`; // #00b894 at varying opacity

    // Dot size: tiny nudge upward as confirmation builds — not a full morph
    var size = baseSize * (1 + progress * 0.25);

    dot.style.boxShadow = `0 0 0 ${ringSpread}px ${ringColor}`;
    dot.style.width     = `${size}px`;
    dot.style.height    = `${size}px`;
    dot.style.transition = 'box-shadow 0.2s ease, width 0.2s ease, height 0.2s ease';
    dot.dataset.prevW    = size;
    dot.dataset.prevH    = size;
  }

  function _clearPulse(dot) {
    dot.style.boxShadow = '';
  }
  
  // Presence-dot styling (joining border, state colours, faded opacity) is set with
  // !important by _morphToPresenceDot. Clear it when a dot becomes a video tile so
  // the tile starts clean; _morphToPresenceDot re-applies it on the way back.
  function _clearPresenceStyling(dot) {
    ['border', 'background', 'color', 'opacity'].forEach(p => dot.style.removeProperty(p));
    dot.querySelectorAll('.dot-label span').forEach(span => {
      span.style.removeProperty('color');
      span.style.removeProperty('font-size');
    });
  }

  function _morphToRect(dot, displayID, w, h,  orchestrator) {
    _clearPulse(dot); // clear confirmation ring — morph is happening
    _clearPresenceStyling(dot);
    dot.dataset.morphed = 'true';
    dot.classList.remove('dot-fade-in');
    dot.style.animation = 'none';
    dot.style.setProperty('--dot-target-opacity', '1');
    dot.style.setProperty('opacity', '1', 'important');
    Object.assign(dot.style, {
      width:        `${w}px`,
      height:       `${h}px`,
      borderRadius: '12px',
      transition:   'width 0.3s ease, height 0.3s ease, border-radius 0.3s ease, left 0.3s ease, top 0.3s ease'
    });
    // Recentre — keep the center point fixed as the rect grows
    var currentLeft = parseFloat(dot.style.left) || 0;
    var currentTop  = parseFloat(dot.style.top)  || 0;
    var prevW       = parseFloat(dot.dataset.prevW) || w;
    var prevH       = parseFloat(dot.dataset.prevH) || h;
    dot.style.left    = `${currentLeft - (w - prevW) / 2}px`;
    dot.style.top     = `${currentTop  - (h - prevH) / 2}px`;
    dot.dataset.prevW = w;
    dot.dataset.prevH = h;

    // Phase 2: attach video if available
    var rosterEntry = _roster[displayID];
    if (rosterEntry?.videoTrackId) {
      _attachVideoToTile(dot, displayID, rosterEntry.videoTrackId, orchestrator);
    }
  }

  function _morphToDot(dot, displayID, size) {
    if (dot.dataset.morphed === 'true') {
      _removeTileVideo(dot);
      dot.dataset.morphed = 'false';
      dot.style.removeProperty('opacity');
      dot.style.removeProperty('animation');
      dot.style.removeProperty('--dot-target-opacity');
    }
    if (dot.dataset.tier === 'feedDot') {
      _removeTileVideo(dot);
      dot.dataset.tier = 'dot';
    }
    var currentLeft = parseFloat(dot.style.left) || 0;
    var currentTop  = parseFloat(dot.style.top)  || 0;
    var prevW       = parseFloat(dot.dataset.prevW) || size;
    var prevH       = parseFloat(dot.dataset.prevH) || size;
    dot.style.left    = `${currentLeft - (size - prevW) / 2}px`;
    dot.style.top     = `${currentTop  - (size - prevH) / 2}px`;
    Object.assign(dot.style, {
      width:        `${size}px`,
      height:       `${size}px`,
      borderRadius: '50%',
      transition:   'width 0.3s ease, height 0.3s ease, border-radius 0.3s ease, left 0.3s ease, top 0.3s ease'
    });
    dot.dataset.prevW = size;
    dot.dataset.prevH = size;
  }

  function _morphToFeedDot(dot, displayID, size, orchestrator) {
    // Large circle with live video playing inside.
    _clearPulse(dot); // clear confirmation ring
    _clearPresenceStyling(dot);
    if (dot.dataset.morphed === 'true') {
      dot.dataset.morphed = 'false';
      dot.style.removeProperty('opacity');
      dot.style.removeProperty('animation');
      dot.style.removeProperty('--dot-target-opacity');
    }
    dot.dataset.tier = 'feedDot';

    var currentLeft = parseFloat(dot.style.left) || 0;
    var currentTop  = parseFloat(dot.style.top)  || 0;
    var prevW       = parseFloat(dot.dataset.prevW) || size;
    var prevH       = parseFloat(dot.dataset.prevH) || size;
    dot.style.left    = `${currentLeft - (size - prevW) / 2}px`;
    dot.style.top     = `${currentTop  - (size - prevH) / 2}px`;

    Object.assign(dot.style, {
      width:        `${size}px`,
      height:       `${size}px`,
      borderRadius: '50%',           // stays circular
      overflow:     'hidden',
      transition:   'width 0.3s ease, height 0.3s ease, left 0.3s ease, top 0.3s ease'
    });
    dot.dataset.prevW = size;
    dot.dataset.prevH = size;

    // Attach video — same helper as rect, video fills the circle via object-fit: cover
    var rosterEntry = _roster[displayID];
    if (rosterEntry?.videoTrackId) {
      _attachVideoToTile(dot, displayID, rosterEntry.videoTrackId, orchestrator);
    }
  }

  function _morphToPresenceDot(dot, displayID, size, presenceState, instant, orchestrator, name) {
    _clearPulse(dot);
    if (dot.dataset.morphed === 'true') _removeTileVideo(dot);
    if (dot.dataset.tier === 'feedDot') _removeTileVideo(dot);
    dot.dataset.morphed = 'false';
    dot.style.removeProperty('opacity');
    dot.style.removeProperty('animation');
    dot.style.removeProperty('--dot-target-opacity');
    dot.dataset.tier    = 'presence';
   
    var currentLeft = parseFloat(dot.style.left) || 0;
    var currentTop  = parseFloat(dot.style.top)  || 0;
    var prevW       = parseFloat(dot.dataset.prevW) || size;
    var prevH       = parseFloat(dot.dataset.prevH) || size;
    dot.style.left    = `${currentLeft - (size - prevW) / 2}px`;
    dot.style.top     = `${currentTop  - (size - prevH) / 2}px`;
   
    var styleDef   = DOTCONF_PRESENCE_STYLES[presenceState] || DOTCONF_PRESENCE_STYLES.invited;
    var hashColor  = _dotconfNameColor(name);

    dot.classList.remove('dotconf-added');
    dot.style.backgroundImage = 'none';
    dot.style.filter = 'none';

    if (presenceState === PRESENCE_STATE.ADDED) {
      dot.classList.add('dotconf-added');
      dot.style.setProperty('background-color', 'transparent', 'important');
      dot.style.setProperty('background-image', 'none', 'important');
      dot.style.setProperty('border', '1px solid rgba(169,160,166,0.35)', 'important'); // lighter, less pronounced
      dot.style.setProperty('color', hashColor || styleDef.color, 'important');
      dot.style.setProperty('opacity', styleDef.opacity, 'important');

    } else if (presenceState === PRESENCE_STATE.INVITED) {
      dot.style.setProperty('background', hashColor || styleDef.background, 'important');
      dot.style.setProperty('border', 'none', 'important');
      dot.style.setProperty('color', '#fff', 'important');
      dot.style.setProperty('opacity', styleDef.opacity, 'important');

    } else {
      dot.style.setProperty('background', styleDef.background, 'important');
      dot.style.setProperty('border', styleDef.border, 'important');
      dot.style.setProperty('color', styleDef.color, 'important');
      dot.style.setProperty('opacity', styleDef.opacity, 'important');

      if (styleDef.useFrozenFrame) {
        var frozen = _frozenFrames[displayID];
        if (frozen) {
          dot.style.setProperty('background-image', `url(${frozen})`, 'important');
          dot.style.backgroundSize     = 'cover';
          dot.style.backgroundPosition = 'center';
          dot.style.filter = 'grayscale(40%) brightness(0.9)';
        }
      }
    }
    
    // .dot-label span hardcodes white text and shrinks each letter to
    // 0.35em/0.4em of the dot's own font-size — both silently override
    // whatever color/size we just set on the parent .dot, since a child's
    // own matching rule always wins over an inherited value regardless of
    // !important on the ancestor. Force both directly on the letter spans.
    var labelColor = dot.style.getPropertyValue('color');
    dot.querySelectorAll('.dot-label span').forEach(function(span) {
      span.style.setProperty('color', labelColor, 'important');
      span.style.setProperty('font-size', '1em', 'important');
    });
   
    var finalStyles = {
      width:        `${size}px`,
      height:       `${size}px`,
      borderRadius: '50%',
      fontSize:     `${Math.max(10, size * 0.32)}px`
    };
    // NEW — skip the transition for one-shot static passes (pre-call lobby
    // view) to avoid a visible double-animation against whatever the
    // platform's own initial paint already did. _tickLayout's live loop
    // still wants smooth transitions for audio-reactive resizing, so it
    // continues calling without this flag (defaults to animated).
    finalStyles.transition = instant
      ? 'none'
      : 'width 0.4s ease, height 0.4s ease, left 0.4s ease, top 0.4s ease';
   
    Object.assign(dot.style, finalStyles);
    dot.dataset.prevW = size;
    dot.dataset.prevH = size;
  }



  function _dotconfApplyStaticPresenceStyles(orchestrator) {
    if (orchestrator._dotconfCallLive) return;
   
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf?.participants) return;
   
    var canvas = document.getElementById('canvas-area');
    if (!canvas) return;
   
    var shorter    = Math.min(canvas.offsetWidth || 800, canvas.offsetHeight || 600);
    var minDotSize = shorter * 0.06;
    
    // Host never shows as a small presence dot pre-call — it's only ever the
    // center tile once live. The generic renderer still creates a normal dot
    // for host (needed so repulsion math keeps other dots clear of that
    // position), so remove it here rather than fighting positions/array
    // alignment upstream.
    var hostDisplayID = _getHostDisplayID(orchestrator);
    var hostP = conf.participants.find(p => p.displayID === hostDisplayID);
    var hostPreviewed = _dotconfIsViewer(orchestrator) && hostP &&
      (hostP.presenceState === 'live' || hostP.presenceState === 'audio_only') &&
      hostDisplayID !== _getMyDotConfParticipantDisplayID(orchestrator);
    if (hostDisplayID && !hostPreviewed) {
      var hostDot = _getDotElement(hostDisplayID);
      if (hostDot) {
        hostDot.remove();
        if (typeof _dotElCache !== 'undefined') _dotElCache.delete(hostDisplayID);
      }
    }
   
    conf.participants.forEach(p => {
      var isLive = p.presenceState === 'live' || p.presenceState === 'audio_only';
      if (isLive) return;
   
      var dot = _getDotElement(p.displayID);
      if (!dot) return;
      _morphToPresenceDot(dot, p.displayID, minDotSize, p.presenceState, true, orchestrator, p.name);
    });
   
    _dotconfRenderPreviews(orchestrator);
  }


  let _lastRepelTime = 0;
  function _repelIfNeeded(orchestrator, canvas, W, H) {
      var now = Date.now();
      if (now - _lastRepelTime < 200) return;
      _lastRepelTime = now;

      var hostDisplayID = _getHostDisplayID(orchestrator);
      var hostDot       = hostDisplayID ? _getDotElement(hostDisplayID) : null;

      // Exclude the host's own dot by reference — it's the fixed centerObstacle,
      // not a movable participant. Including it let the center-obstacle loop
      // push it away from its own position (dist≈0 → arbitrary direction from
      // floating-point noise), and let dot-dot collision move it too.
      var dots = [...canvas.querySelectorAll('.dot:not(.dot-bg):not(.dotconf-producer-dot)')]
        .filter(d => d !== hostDot);

      if (dots.length < 2) return;

      var positions = dots.map(d => ({
        x: parseFloat(d.style.left) + parseFloat(d.style.width)  / 2,
        y: parseFloat(d.style.top)  + parseFloat(d.style.height) / 2
      }));

      var sizes = dots.map(d => {
        var w = parseFloat(d.style.width)  || 20;
        var h = parseFloat(d.style.height) || 20;
        return d.dataset.morphed === 'true'
          ? Math.sqrt(w * w + h * h) / 2
          : w / 2;
      });

      var centerObstacle = hostDot && hostDot.itemData?.presenceState === 'live'
        ? { x: W / 2, y: (canvas.offsetHeight || H) / 2, r: HOST_CENTER_RADIUS }
        : null;

      orchestrator._repelPositions(positions, sizes, W, canvas.offsetHeight || H, 16, centerObstacle);

      dots.forEach((dot, i) => {
        var w = parseFloat(dot.style.width)  || 20;
        var h = parseFloat(dot.style.height) || 20;
        dot.style.left = `${positions[i].x - w / 2}px`;
        dot.style.top  = `${positions[i].y - h / 2}px`;
      });
  }

  function _getHostDisplayID(orchestrator) {
    // The host is the participant whose displayID matches the hostUUID in the path
    // They created the conference — their participant entity was added by themselves
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf?.participants) return null;
    // Host participant has presenceState that was set first, or we can match
    // against the tenantId (host displayID) stored in currentPath[0]
    var notProducer = p => !_dotconfIsProducerPid(orchestrator, p.displayID);
    var flagged = conf.participants.find(p => notProducer(p) &&
      (p.isHost === true || (_roster[p.displayID] && _roster[p.displayID].isHost === true)));
    if (flagged) return flagged.displayID;
    var crewHost = conf.participants.find(p => _dotconfRoleOf(orchestrator, p.displayID) === 'host');
    if (crewHost) return crewHost.displayID;
    var tenantDisplayID = orchestrator.currentPath?.[0]?.displayID;
    if (_ownerRole === 'producer') return null;
    return conf.participants.find(p => p.displayID === tenantDisplayID)?.displayID || null;
  }
  
  function _createHostCenterTile(hostDisplayID, hostLabel, hostColor) {
    var canvas = document.getElementById('canvas-area');
    if (canvas) {
      canvas.querySelectorAll('[data-displayid="' + hostDisplayID + '"]').forEach(el => el.remove());
    }

    var dot = document.createElement('div');
    dot.className = 'dot dot-fade-in';
    dot.dataset.displayid = hostDisplayID;

    // Critical: _rebuildDotCache() scans for `.itemData.displayID` (a JS
    // property the platform's own renderer sets on dots it creates) to
    // repopulate _dotElCache after every render(). Without this, our
    // manually-created tile is invisible to that scan — it gets orphaned
    // from the cache on the next rebuild, _tickLayout thinks it doesn't
    // exist, and creates a second one. Setting this makes our tile survive
    // the same rebuild cycle as every platform-created dot.
    dot.itemData = { displayID: hostDisplayID };

    dot.style.cssText = `
      position: absolute;
      display: flex; align-items: center; justify-content: center;
      border-radius: 50%;
      background: ${hostColor || '#888'};
      color: #fff; font-weight: bold;
      overflow: hidden;
      left: 0px; top: 0px;
      width: 20px; height: 20px;
      z-index: 11;
    `;
    dot.textContent = hostLabel || '';

    if (canvas) canvas.appendChild(dot);

    _dotElCache.set(hostDisplayID, dot);
    return dot;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // Bubble layout engine (in-call)
  //
  // _tickLayout (200 ms) decides who matters: confirmed speakers, pins, who gets
  // video. This engine turns those decisions into a weight and a shape per
  // participant and animates the canvas with requestAnimationFrame:
  //   • bubble area ∝ weight, total area normalised to ~half the canvas
  //   • host fixed at the centre; everyone else has a home angle (from their
  //     ID hash) and springs back to it after being pushed aside
  //   • the top K speakers morph from circle to tile (16:9 or square)
  //   • people not in the call sit as small dots around the edge
  // Elements are moved with transform only; width/height change only while a
  // bubble is actually resizing. The loop sleeps once everything is at rest
  // and is woken by _tickLayout, a canvas resize, or a re-render.
  // ─────────────────────────────────────────────────────────────────────────────

  var BUBBLE_FILL_LANDSCAPE = 0.46;  // fraction of canvas area the pack aims to cover
  var BUBBLE_FILL_PORTRAIT  = 0.42;
  var BUBBLE_TILE_CORNER    = 14;    // px corner radius of rect/square tiles
  var BUBBLE_GLOW_RGB       = '0,184,148'; // "about to grow" glow (#00b894)
  var BUBBLE_SHRINK_HOLD_MS = 1200;    // a speaker keeps full size this long after they stop
  var BUBBLE_SHRINK_EASE    = 0.025;   // per-frame ease when shrinking (growing uses 0.06)
  var BUBBLE_HOME_PULL      = 0.035;   // spring back to the home angle — strong enough that every
                                       // screen settles the same way, whatever the starting positions
  var BUBBLE_WEIGHT = {
    solo: 9, duo: 5.5, trio: 3.8,    // confirmed speaker(s), by how many are talking
    recent: 1.4,                     // extra weight for a recent speaker, decays (half-life 2.5 s)
    host: 2.2,                       // host floor
    video: 1.6,                      // shown with video (feed tier)
    pinned: 3,                       // host-pinned participant
    live: 1, joining: 0.8
  };

  // shape: 'rect' | 'square' | 'circle' | null (auto: rect on landscape canvas,
  // square on portrait). topK: how many of the largest bubbles become tiles.
  // Exposed as orchestrator.dotconfSetBubbleLayout — the admin control later.
  // Conference-wide: set by the host (later also the producer), stored on the
  // conference record and pushed to everyone. shape null = automatic
  // (wide tiles on a landscape screen, square on portrait).
  var _bubbleOpts = { shape: null, topK: 2 };
  try { localStorage.removeItem('dotconf_bubble_shape'); } catch (e) { /* old per-viewer setting */ }

  var _bubbles       = new Map();  // displayID → bubble state
  var _bubbleActive  = false;
  var _bubbleRaf     = null;
  var _bubbleCanvas  = null;
  var _bubbleW = 0, _bubbleH = 0;
  var _bubbleRO      = null;       // ResizeObserver on the canvas
  var _bubbleMO      = null;       // MutationObserver: re-render replaced the dots
  var _bubbleFill    = BUBBLE_FILL_LANDSCAPE;
  var _bubbleCalm    = 0;
  var _bubbleLastT   = 0;
  var _bubbleOrch    = null;
  var _bubbleLooksArgs = null;     // last args to _bubbleApplyLooks, reused after a re-render
  var _bubbleRebindPending = false;

  function _bubbleHash(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return h;
  }
  function _lerp(a, b, t) { return a + (b - a) * t; }
  function _clampN(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function _bubbleShape() {
    if (_bubbleOpts.shape === 'split' || _bubbleOpts.shape === 'full') return 'rect'; // fixed layouts are show-only
    if (_bubbleOpts.shape) return _bubbleOpts.shape;
    return _bubbleW && _bubbleW < _bubbleH ? 'square' : 'rect';
  }
  // Tile half-extents per unit radius, at equal area to the circle (≈ π r²).
  function _bubbleTileF(shape) {
    if (shape === 'rect')   return [1.18, 0.665];
    if (shape === 'square') return [0.9, 0.9];
    return [1, 1];
  }

  function _bubbleMeasure() {
    if (!_bubbleCanvas) return;
    _bubbleW = _bubbleCanvas.offsetWidth  || 0;
    _bubbleH = _bubbleCanvas.offsetHeight || 0;
  }

  function _bubbleEnsureCanvas() {
    var canvas = document.getElementById('canvas-area');
    if (!canvas || canvas === _bubbleCanvas) return;
    if (_bubbleRO) _bubbleRO.disconnect();
    if (_bubbleMO) _bubbleMO.disconnect();
    _bubbleCanvas = canvas;
    _bubbleMeasure();
    if (typeof ResizeObserver === 'function') {
      _bubbleRO = new ResizeObserver(() => { _bubbleMeasure(); _bubbleWake(); });
      _bubbleRO.observe(canvas);
    }
    if (typeof MutationObserver === 'function') {
      _bubbleMO = new MutationObserver(() => _bubbleRebindSoon());
      _bubbleMO.observe(canvas, { childList: true });
    }
  }

  function _bubbleCreate(id) {
    var home = (_bubbleHash(id) % 3600) / 3600 * Math.PI * 2;
    var W = _bubbleW || 800, H = _bubbleH || 600;
    return {
      id: id, home: home,
      x: W / 2 + Math.cos(home) * W * 0.3, y: H / 2 + Math.sin(home) * H * 0.3,
      vx: 0, vy: 0, hw: 10, hh: 10,
      w: 1, tw: 1, m: 0, tm: 0, cf: 0, tcf: 0, recent: 0, lastUpd: 0,
      spk: 0, tspk: 0, lastSpoke: 0,
      host: false, outer: false, el: null, placed: false,
      look: null, kind: null, pw: -1, ph: -1, prad: -1, pcf: -1
    };
  }

  function _bubbleBind(b, el) {
    if (!b.placed && _bubbleCanvas) {
      // First time we see this person: start from wherever the pre-call layout
      // put their dot, so joining doesn't make everything jump.
      var cr = _bubbleCanvas.getBoundingClientRect(), er = el.getBoundingClientRect();
      if (er.width > 0) {
        b.x = er.left - cr.left + er.width / 2;
        b.y = er.top  - cr.top  + er.height / 2;
        b.hw = er.width / 2; b.hh = er.height / 2;
      }
    }
    b.placed = true;
    b.el = el;
    b.look = null;
    b.pw = b.ph = b.prad = b.pcf = -1;
    el.dataset.dcBubble = '1';
    // The platform's dot-fade-in animation holds its end values and beats inline
    // styles — it would override our transform and park the dot at (0,0).
    el.classList.remove('dot-fade-in');
    el.style.animation = 'none';
    el.style.transition = 'none';
    el.style.left = '0px';
    el.style.top  = '0px';
    el.style.margin = '0';
    el.style.willChange = 'transform';
    el.style.transform = 'translate3d(' + (b.x - b.hw) + 'px,' + (b.y - b.hh) + 'px,0)';
    el.style.width  = (2 * b.hw) + 'px';
    el.style.height = (2 * b.hh) + 'px';
  }

  function _bubbleRelease(b) {
    var el = b.el;
    if (!el || !el.isConnected) return;
    ['transform', 'will-change', 'box-shadow', 'z-index'].forEach(p => el.style.removeProperty(p));
    delete el.dataset.dcBubble;
  }

  // Attach every bubble to its current DOM element. render() can replace the
  // dots at any time (SSE updates, screen-share relayout); physics state lives
  // here, keyed by displayID, so new elements just pick up where the old left off.
  function _bubbleBindAll(orchestrator, conf, hostDisplayID, hostLive) {
    if (!_bubbleCanvas || !conf || !conf.participants) return false;
    var stale = false;
    _bubbles.forEach(b => { if (!b.el || !b.el.isConnected) stale = true; });
    if (stale) _rebuildDotCache();

    var rebound = false;
    conf.participants.forEach(p => {
      var b = _bubbles.get(p.displayID);
      if (!b) return;
      var el = _getDotElement(p.displayID);
      if (el && !el.isConnected) el = null;
      if (!el && p.displayID === hostDisplayID) {
        // Pre-call styling removes the host's dot; in a call the host always has
        // one at the centre — video when they're in, a small presence dot when not.
        el = _createHostCenterTile(p.displayID, p.dotLabel, p.metadata?.displayConfig?.color);
      }
      if (el && el !== b.el) { _bubbleBind(b, el); rebound = true; }
      if (!el) b.el = null;
    });
    return rebound;
  }

  function _bubbleRebindSoon() {
    if (!_bubbleActive || _bubbleRebindPending) return;
    _bubbleRebindPending = true;
    requestAnimationFrame(() => {
      _bubbleRebindPending = false;
      if (!_bubbleActive || !_bubbleOrch) return;
      var conf = _getCurrentDotConf(_bubbleOrch);
      var hostId = _getHostDisplayID(_bubbleOrch);
      var hostB  = hostId ? _bubbles.get(hostId) : null;
      if (_bubbleBindAll(_bubbleOrch, conf, hostId, !!(hostB && hostB.host)) && _bubbleLooksArgs) {
        var a = _bubbleLooksArgs;
        _bubbleApplyLooks(_bubbleOrch, conf, a.videoTierIds, a.tileIds, a.myId);
      }
      _bubbleWake();
    });
  }

  // Called from _tickLayout. Sets each bubble's target weight / glow, picks
  // the tiles, and returns the set of displayIDs shown as tiles.
  function _bubbleUpdate(orchestrator, conf, s) {
    _bubbleOrch = orchestrator;
    _bubbleEnsureCanvas();

    var homes = _dotconfHomeAngles(conf.participants, s.hostDisplayID);
    var active = s.confirmedIds.size;
    var big = active <= 1 ? BUBBLE_WEIGHT.solo : active === 2 ? BUBBLE_WEIGHT.duo : BUBBLE_WEIGHT.trio;
    var seen = new Set();
    var changed = false;

    conf.participants.forEach(p => {
      var id = p.displayID;
      if (!id) return;
      seen.add(id);
      var st = p.presenceState;
      var inPack = st === 'live' || st === 'audio_only' || st === 'joining';

      var b = _bubbles.get(id);
      if (!b) { b = _bubbleCreate(id); _bubbles.set(id, b); changed = true; }
      var hm = homes.get(id);
      if (hm !== undefined && hm !== b.home) { b.home = hm; b.side = null; changed = true; }

      var wasOuter = b.outer, wasSlot = b.hostSlot;
      var isHostRow = id === s.hostDisplayID;
      b.host     = isHostRow && s.hostLive;
      b.hostSlot = isHostRow && !s.hostLive;   // host not in the call: a small dot holds the centre
      b.outer    = !inPack && !isHostRow;
      if (wasSlot !== b.hostSlot) changed = true;
      if (wasOuter !== b.outer) changed = true;

      var dtu = b.lastUpd ? s.now - b.lastUpd : 0;
      b.lastUpd = s.now;
      var confirmed = s.confirmedIds.has(id);
      b.recent = confirmed ? 1 : b.recent * Math.pow(0.5, dtu / 2500);
      if (confirmed) b.lastSpoke = s.now;
      var holding = b.lastSpoke && (s.now - b.lastSpoke) < BUBBLE_SHRINK_HOLD_MS;
      b.speaking = confirmed || holding || b.recent > 0.5;   // only speakers may outgrow the host
      b.tspk = b.speaking ? 1 : 0;                           // eased in the frame loop

      var tw = st === 'joining' ? BUBBLE_WEIGHT.joining
                                : BUBBLE_WEIGHT.live + b.recent * BUBBLE_WEIGHT.recent;
      if (s.videoishIds.has(id)) tw = Math.max(tw, BUBBLE_WEIGHT.video);
      if (s.pinnedIds.has(id))   tw = Math.max(tw, BUBBLE_WEIGHT.pinned);
      if (confirmed || holding)  tw = big;
      if (b.host)                tw = Math.max(tw, BUBBLE_WEIGHT.host);
      b.tw = tw;

      b.tcf = s.confirmingSet.has(id)
        ? Math.min(1, (s.now - (_speakingStarted[id] || s.now)) / CONFIRM_MS,
                      (_speechHeardTicks[id] || 0) / SPEECH_CONFIRM_TICKS)
        : 0;

      if (Math.abs(b.tw - b.w) > 0.01 || Math.abs(b.tcf - b.cf) > 0.01 ||
          Math.abs(b.tspk - b.spk) > 0.01) changed = true;
    });

    _bubbles.forEach((b, id) => {
      if (!seen.has(id)) { _bubbleRelease(b); _bubbles.delete(id); changed = true; }
    });

    if (_bubbleBindAll(orchestrator, conf, s.hostDisplayID, s.hostLive)) changed = true;

    // Tiles: the top K bubbles by current weight (the host counts, so there is
    // always at least one tile), with hysteresis so a tile doesn't flicker back
    // to a circle during a short pause. Bubbles at plain live weight never qualify.
    var K = _bubbleShape() === 'circle' ? 0 : _bubbleOpts.topK;
    var tileIds = new Set();
    var ranked = [];
    _bubbles.forEach(b => { if (b.outer || b.hostSlot) b.tm = 0; else ranked.push(b); });
    ranked.sort((a, c) => c.w - a.w);
    ranked.forEach((b, rank) => {
      var on = K > 0 && (b.m > 0.5 ? (rank < K + 1 && b.w > 1.15)   // keep: may slip one place
                                   : (rank < K && b.w > 1.3));       // become
      b.tm = on ? 1 : 0;
      if (on) tileIds.add(b.id);
      if (Math.abs(b.tm - b.m) > 0.01) changed = true;
    });

    if (changed) _bubbleWake();
    return tileIds;
  }

  // What each bubble shows. Applied only when it changes (or after a re-render),
  // never per frame.
  function _bubbleApplyLooks(orchestrator, conf, videoTierIds, tileIds, myId) {
    _bubbleLooksArgs = { videoTierIds: videoTierIds, tileIds: tileIds, myId: myId };
    if (!conf || !conf.participants) return;

    conf.participants.forEach(p => {
      var id = p.displayID;
      var b  = _bubbles.get(id);
      if (!b || !b.el) return;
      var st = p.presenceState;

      var hasVid;
      if (id === myId) {
        hasVid = !!(_localStream && _localStream.getVideoTracks()[0]) && !_cameraOff;
      } else {
        var r = _roster[id];
        hasVid = !!(r && r.videoTrackId) && !(_mediaState[id] || {}).cameraOff && st !== 'audio_only';
      }
      var kind = (!b.outer && hasVid && videoTierIds.has(id))
        ? (tileIds.has(id) ? 'tile' : 'feed')
        : 'presence';
      var look = kind + ':' + (kind === 'presence' ? st : '');
      if (look === b.look) return;

      var el = b.el;
      b.look = look;
      b.kind = kind;

      if (kind === 'presence') {
        var d = Math.max(8, Math.round(2 * Math.min(b.hw, b.hh))) || 20;
        _morphToPresenceDot(el, id, d, st, true, orchestrator, p.name);
        // _morphToPresenceDot sets left/top/size/transition for the old
        // layout and clears the inline animation — put the engine's back.
        el.classList.remove('dot-fade-in');
        el.style.animation = 'none';
        if (!el.style.getPropertyValue('opacity')) el.style.setProperty('opacity', '1', 'important');
        el.style.transition = 'none';
        el.style.left = '0px';
        el.style.top  = '0px';
      } else {
        _clearPulse(el);
        _clearPresenceStyling(el);
        el.classList.remove('dot-fade-in', 'dotconf-added');
        el.style.animation = 'none';
        el.style.setProperty('--dot-target-opacity', '1');
        el.style.setProperty('opacity', '1', 'important');
        el.style.setProperty('background', '#1b2033', 'important'); // dark until the first frame arrives
        el.style.filter   = 'none';
        el.style.overflow = 'hidden';
        el.dataset.morphed = kind === 'tile' ? 'true' : 'false';
        el.dataset.tier    = kind === 'tile' ? 'rect' : 'feedDot';
        var rr = _roster[id];
        _attachVideoToTile(el, id, rr ? rr.videoTrackId : null, orchestrator);
        if (el.querySelector('video.dotconf-tile-video')) _dotconfEnsureTileLabel(el, id, orchestrator);
      }
      el.style.zIndex = (b.host || b.hostSlot) ? '8' : kind === 'tile' ? '7' : b.outer ? '4' : '5';
      b.pw = b.ph = b.prad = b.pcf = -1; // force a geometry repaint
      _bubbleWake();
    });
  }

  function _bubbleWake() {
    _bubbleCalm = 0;
    if (!_bubbleActive || _bubbleRaf) return;
    _bubbleLastT = 0;
    _bubbleRaf = requestAnimationFrame(_bubbleFrame);
  }

  // Push A and B apart if they overlap. Circles below m=0.5, rects above.
  function _bubbleCollide(A, B, G, dry) {
    var ar = A.m > 0.5, br = B.m > 0.5;
    var dx = B.x - A.x, dy = B.y - A.y;
    var nx = 0, ny = 0, o = 0;
    if (!ar && !br) {
      var ra = Math.max(A.hw, A.hh), rb = Math.max(B.hw, B.hh), d = Math.hypot(dx, dy) || 0.01;
      o = ra + rb + G - d; nx = dx / d; ny = dy / d;
    } else if (ar && br) {
      var ox = A.hw + B.hw + G - Math.abs(dx), oy = A.hh + B.hh + G - Math.abs(dy);
      if (ox <= 0 || oy <= 0) return 0;
      if (ox < oy) { o = ox; nx = Math.sign(dx) || 1; ny = 0; }
      else         { o = oy; nx = 0; ny = Math.sign(dy) || 1; }
    } else {
      var R = ar ? A : B, C = ar ? B : A, cr = Math.max(C.hw, C.hh);
      var qx = _clampN(C.x, R.x - R.hw, R.x + R.hw), qy = _clampN(C.y, R.y - R.hh, R.y + R.hh);
      var ex = C.x - qx, ey = C.y - qy, dd = Math.hypot(ex, ey), ux, uy;
      if (dd < 0.01) {
        var px = R.hw - Math.abs(C.x - R.x), py = R.hh - Math.abs(C.y - R.y);
        if (px < py) { ux = Math.sign(C.x - R.x) || 1; uy = 0; o = px + cr + G; }
        else         { ux = 0; uy = Math.sign(C.y - R.y) || 1; o = py + cr + G; }
      } else { ux = ex / dd; uy = ey / dd; o = cr + G - dd; }
      nx = ar ? ux : -ux; ny = ar ? uy : -uy;
    }
    if (o <= 0) return 0;
    if (dry) return o;
    var sa = Math.max(A.hw, A.hh), sb = Math.max(B.hw, B.hh);
    var wa = sb / (sa + sb), wb = sa / (sa + sb);
    if (A.host || A.hostSlot) { wa = 0; wb = 1; } else if (B.host || B.hostSlot) { wa = 1; wb = 0; }
    if (A.outer) { wa *= 0.2; wb = 1 - wa; }
    if (B.outer) { wb *= 0.2; wa = 1 - wb; }
    A.x -= nx * o * wa; A.y -= ny * o * wa;
    B.x += nx * o * wb; B.y += ny * o * wb;
    return o;
  }

  // Move b out of the fixed centre bubble C along the axis with room. Boxes are
  // used when either is a tile (rect/square); round pairs are left to the
  // circular collision, which can already slide around.
  function _bubbleSeparateFromCentre(b, C, G, inset, W, H) {
    if (b.m <= 0.5 && C.m <= 0.5) return;
    var bw = b.m > 0.5 ? b.hw : Math.max(b.hw, b.hh);
    var bh = b.m > 0.5 ? b.hh : Math.max(b.hw, b.hh);
    var gx = C.hw + bw + G, gy = C.hh + bh + G;
    if (Math.abs(b.x - C.x) >= gx || Math.abs(b.y - C.y) >= gy) return; // already clear
    var minX = b.hw + inset, maxX = W - b.hw - inset;
    var minY = b.hh + inset, maxY = H - b.hh - inset;
    // Left, right, above, below — with the direction each side faces.
    var options = [
      { side: 0, x: C.x - gx, y: b.y, dir: Math.PI },
      { side: 1, x: C.x + gx, y: b.y, dir: 0 },
      { side: 2, x: b.x, y: C.y - gy, dir: -Math.PI / 2 },
      { side: 3, x: b.x, y: C.y + gy, dir: Math.PI / 2 }
    ].filter(o => o.x >= minX - 0.5 && o.x <= maxX + 0.5 && o.y >= minY - 0.5 && o.y <= maxY + 0.5);
    if (!options.length) return; // no side has room yet — auto-fit will shrink things

    // Stay on the side already chosen (no flip-flopping); otherwise take the
    // side that faces this person's home angle, so every screen agrees.
    var best = options.find(o => o.side === b.side);
    if (!best) {
      var angDist = a => { var d = Math.abs(a - b.home) % (2 * Math.PI); return d > Math.PI ? 2 * Math.PI - d : d; };
      best = options.reduce((m, o) => (angDist(o.dir) < angDist(m.dir) ? o : m));
    }
    b.side = best.side;
    b.x = _clampN(best.x, minX, maxX);
    b.y = _clampN(best.y, minY, maxY);
    b.vx = b.vy = 0;
  }

  function _bubbleFrame(t) {
    _bubbleRaf = null;
    if (!_bubbleActive) return;
    var dt = _bubbleLastT ? Math.min(50, t - _bubbleLastT) : 16.7;
    _bubbleLastT = t;

    if (!_bubbleW || !_bubbleH) _bubbleMeasure();
    var W = _bubbleW, H = _bubbleH;
    if (!W || !H) return;

    var f   = dt / 16.7;
    var cx  = W / 2, cy = H / 2;
    var G   = Math.max(12, Math.min(W, H) * 0.026); // gap between bubbles
    var pad = 10;
    var ease  = 1 - Math.pow(0.94, f);
    var sEase = 1 - Math.pow(1 - BUBBLE_SHRINK_EASE, f);
    var mEase = 1 - Math.pow(0.91, f);
    var cEase = 1 - Math.pow(0.80, f);
    var tf  = _bubbleTileF(_bubbleShape());

    var pack = [], outer = [], host = null, slot = null, moved = 0;
    _bubbles.forEach(b => {
      var hasEl = b.el && b.el.isConnected;
      if (!hasEl && !b.host && !b.hostSlot) return; // the centre is held even without an element
      var dw = (b.tw - b.w) * (b.tw < b.w ? sEase : ease);   // grow briskly, shrink gently
      var dm = (b.tm - b.m) * mEase, dc = (b.tcf - b.cf) * cEase;
      var ds = (b.tspk - (b.spk || 0)) * (b.tspk < b.spk ? sEase : ease);
      b.w += dw; b.m += dm; b.cf += dc; b.spk = (b.spk || 0) + ds;
      moved = Math.max(moved, Math.abs(ds) * 40);
      moved = Math.max(moved, Math.abs(dw) * 20, Math.abs(dm) * 40, Math.abs(dc) * 40);
      if (b.outer) outer.push(b);
      else if (b.hostSlot) slot = b;
      else pack.push(b);
      if (b.host) host = b;
    });
    // Same order on every screen, so collisions resolve the same way everywhere.
    var byId = (a, c) => (a.id < c.id ? -1 : a.id > c.id ? 1 : 0);
    pack.sort(byId); outer.sort(byId);
    var all = pack.concat(outer);
    if (slot) all.push(slot);
    if (!all.length) return;

    var prev = all.map(b => [b.x, b.y, b.hw, b.hh]);

    // People not in the call sit in a ring along the canvas edge. Keep that
    // ring free: the pack (host included) is sized and clamped inside it.
    var or   = Math.max(8, Math.min(W, H) * 0.028);
    var band = outer.length ? 2 * or + 16 : 0;
    var iw = W - 2 * band, ih = H - 2 * band;

    // Radii: total pack area ≈ _bubbleFill of the inner area.
    var sum = pack.reduce((a, b) => a + Math.PI * b.w, 0) || 1;
    var k = Math.sqrt(_bubbleFill * iw * ih / sum);
    var ext = b => [_lerp(1, tf[0], b.m), _lerp(1, tf[1], b.m)];

    // Host size caps: a quiet host leaves room for everyone; a speaking host
    // may grow like any other speaker. All caps shrink with auto-fit (fitScale),
    // so a layout that can't resolve always gets smaller until it does.
    var target    = W / H < 0.8 ? BUBBLE_FILL_PORTRAIT : BUBBLE_FILL_LANDSCAPE;
    var fitScale  = Math.min(1, Math.sqrt(_bubbleFill / target));
    var silentCap = (pack.length === 1 ? 0.36 : 0.3) * Math.min(iw, ih) * fitScale;
    var talkCap   = 0.42 * Math.min(iw, ih) * fitScale;

    var hostHW = 0, hostHH = 0;
    if (host) {
      var he = ext(host);
      var hostCap = Math.min(
        _lerp(silentCap, talkCap, host.spk || 0) / Math.max(he[0], he[1]),
        (iw / 2 - G) / he[0],
        (ih / 2 - G) / he[1]);
      var hr = Math.min(k * Math.sqrt(host.w), hostCap);
      host.hw = hr * he[0]; host.hh = hr * he[1];
      host.x = cx; host.y = cy; host.vx = host.vy = 0;
      hostHW = host.hw; hostHH = host.hh;
    } else if (slot) {
      // Host hasn't joined: keep the centre for them with a small fixed dot,
      // so nobody else (including me) settles in the middle.
      slot.hw = slot.hh = or * 1.6;
      slot.x = cx; slot.y = cy; slot.vx = slot.vy = 0;
      hostHW = slot.hw; hostHH = slot.hh;
    }

    // The host's quiet size (equal-area radius) is the ceiling for everyone who
    // isn't speaking — also while the host speaks, so the others don't grow with
    // them, and before the host has joined. Measured in the host's current shape:
    // a 16:9 tile has to be smaller than its circle to fit the same space.
    var qe = host ? ext(host) : [1, 1];
    var hostRef = Math.min(k * Math.sqrt(BUBBLE_WEIGHT.host),
                           silentCap / Math.max(qe[0], qe[1]),
                           (iw / 2 - G) / qe[0],
                           (ih / 2 - G) / qe[1]);

    var portraitPull  = H / W > 1 ? 1.6 : 1;
    var landscapePull = W / H > 1 ? 1.6 : 1;
    pack.forEach(b => {
      if (b.host) return;
      var e = ext(b);
      // A bubble must fit either beside the host or above/below it.
      var beside = Math.min((iw / 2 - hostHW - G - pad) / (2 * e[0]), (ih - 2 * pad) / (2 * e[1]));
      var above  = Math.min((iw - 2 * pad) / (2 * e[0]), (ih / 2 - hostHH - G - pad) / (2 * e[1]));
      var r = Math.min(k * Math.sqrt(b.w), Math.max(beside, above, 10) * fitScale);
      // Non-speakers stay below the host; blend the limit in as speech fades.
      var quietCap = hostRef * 0.85;
      if (r > quietCap) r = quietCap + (r - quietCap) * (b.spk || 0);
      b.hw = r * e[0]; b.hh = r * e[1];

      // Pull toward the host, plus a spring back to this person's home angle.
      var g = 0.0018;
      b.vx += (cx - b.x) * g * f * portraitPull;
      b.vy += (cy - b.y) * g * f * landscapePull;
      var nx = (b.x - cx) / W, ny = (b.y - cy) / H, nd = Math.hypot(nx, ny);
      var tx = cx + Math.cos(b.home) * nd * W, ty = cy + Math.sin(b.home) * nd * H;
      b.vx += (tx - b.x) * BUBBLE_HOME_PULL * f;
      b.vy += (ty - b.y) * BUBBLE_HOME_PULL * f;
      b.vx *= 0.84; b.vy *= 0.84;
      b.x += b.vx * f; b.y += b.vy * f;
    });

    outer.forEach(b => {
      b.hw = b.hh = or;
      var ax = cx + Math.cos(b.home) * (W / 2 - or - 14);
      var ay = cy + Math.sin(b.home) * (H / 2 - or - 14);
      b.x += (ax - b.x) * 0.08 * f; b.y += (ay - b.y) * 0.08 * f;
    });

    var centre = host || slot;
    var resid = 0, L = all.length;
    for (var it = 0; it < 6; it++) {
      resid = 0;
      // Alternate pass direction so resolution order adds no rotational drift.
      for (var a = 0; a < L; a++) for (var c = a + 1; c < L; c++) {
        resid += it % 2 ? _bubbleCollide(all[L - 1 - a], all[L - 1 - c], G)
                        : _bubbleCollide(all[a], all[c], G);
      }
      all.forEach(b => {
        if (b.host || b.hostSlot) return;
        var inset = b.outer ? pad : band + pad; // pack stays inside the edge ring
        b.x = _clampN(b.x, b.hw + inset, W - b.hw - inset);
        b.y = _clampN(b.y, b.hh + inset, H - b.hh - inset);
        // The centre bubble never moves, and clamping can push a bubble back
        // into it: move it out on a side that has room. Done inside the loop
        // so neighbours get to respond on the next pass.
        if (centre && b !== centre) _bubbleSeparateFromCentre(b, centre, G, inset, W, H);
      });
    }

    // Measure what overlap is left (without moving anything).
    resid = 0;
    for (var a2 = 0; a2 < L; a2++) for (var c2 = a2 + 1; c2 < L; c2++) {
      resid += _bubbleCollide(all[a2], all[c2], G * 0.5, true);
    }

    // Auto-fit: shrink everything while anything still overlaps, grow back when it can.
    if (resid > 1) { _bubbleFill = Math.max(0.22, _bubbleFill - 0.004 * f); moved = Math.max(moved, 1); }
    else if (_bubbleFill < target) { _bubbleFill = Math.min(target, _bubbleFill + 0.0012 * f); moved = Math.max(moved, 1); }

    all.forEach((b, i) => {
      var p = prev[i];
      moved = Math.max(moved, Math.abs(b.x - p[0]), Math.abs(b.y - p[1]), Math.abs(b.hw - p[2]), Math.abs(b.hh - p[3]));
      if (b.el && b.el.isConnected) _bubblePaint(b);
    });

    _bubbleCalm = moved < 0.08 ? _bubbleCalm + 1 : 0;
    if (_bubbleCalm < 20) _bubbleRaf = requestAnimationFrame(_bubbleFrame);
  }

  function _bubblePaint(b) {
    var el = b.el, s = el.style;
    var w = 2 * b.hw, h = 2 * b.hh;
    if (Math.abs(w - b.pw) > 0.4 || Math.abs(h - b.ph) > 0.4) {
      s.width = w + 'px'; s.height = h + 'px';
      b.pw = w; b.ph = h;
      if (b.kind === 'presence') s.fontSize = Math.max(10, Math.min(w, h) * 0.32) + 'px';
    }
    var rad = _lerp(Math.min(b.hw, b.hh), BUBBLE_TILE_CORNER, b.m);
    if (Math.abs(rad - b.prad) > 0.4) { s.borderRadius = rad + 'px'; b.prad = rad; }
    s.transform = 'translate3d(' + (b.x - b.hw).toFixed(1) + 'px,' + (b.y - b.hh).toFixed(1) + 'px,0)';
    if (Math.abs(b.cf - b.pcf) > 0.01) {
      b.pcf = b.cf;
      s.boxShadow = b.cf > 0.01
        ? '0 0 ' + (8 + b.cf * 28).toFixed(1) + 'px ' + (b.cf * 4).toFixed(1) + 'px rgba(' + BUBBLE_GLOW_RGB + ',' + (b.cf * 0.75).toFixed(2) + ')'
        : '';
    }
  }

  function _bubbleStart(orchestrator) {
    _bubbleOrch = orchestrator;
    _bubbleActive = true;
    _bubbleFill = BUBBLE_FILL_LANDSCAPE;
    _bubbleEnsureCanvas();
    _bubbleWake();
  }

  function _bubbleStop() {
    _bubbleActive = false;
    if (_bubbleRaf) { cancelAnimationFrame(_bubbleRaf); _bubbleRaf = null; }
    if (_bubbleRO) { _bubbleRO.disconnect(); _bubbleRO = null; }
    if (_bubbleMO) { _bubbleMO.disconnect(); _bubbleMO = null; }
    _bubbles.forEach(b => _bubbleRelease(b));
    _bubbles.clear();
    _bubbleCanvas = null;
    _bubbleW = _bubbleH = 0;
    _bubbleLooksArgs = null;
  }

  // Apply a layout on this screen only. Called for the conference layout (roster,
  // SSE) and optimistically when the host changes it.
  function _dotconfSetBubbleLayout(opts) {
    opts = opts || {};
    if ('shape' in opts) _bubbleOpts.shape = ['rect', 'square', 'circle', 'split', 'full'].includes(opts.shape) ? opts.shape : null;
    if ('topK'  in opts && opts.topK != null) _bubbleOpts.topK = _clampN(parseInt(opts.topK, 10) || 2, 2, 3);
    _syncLayoutToggle();
    _bubbleWake();
    _showWake();
    if (_bubbleOrch && _layoutInterval) _tickLayout(_bubbleOrch); // re-pick tiles now, not on the next tick
    return Object.assign({}, _bubbleOpts);
  }

  // Host changes the layout for everyone: show it here at once, then save; the
  // server broadcasts it to every screen (including this one).
  async function _dotconfRequestLayout(orchestrator, opts) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_dotconfCanRun(orchestrator)) return;
    var before = Object.assign({}, _bubbleOpts);
    var next   = Object.assign({}, before, opts);
    _dotconfSetBubbleLayout(next);
    try {
      await _cfApi('POST /' + conf.displayID + '/layout?tenantId=' + _getTenantId(orchestrator),
                   { shape: next.shape, topK: next.topK });
    } catch (e) {
      console.error('[dotconf] layout change failed:', e);
      _dotconfSetBubbleLayout(before);
      _showError('Could not change the layout — please try again.');
    }
  }


  // ── Layout switch for the context bar ────────────────────────────────────────
  // Three icon buttons: bubbles / wide tiles / square tiles. Built by the
  // extension, inserted by renderContextBar via window.app.dotconfBuildLayoutToggle().
  // Per-viewer for now (remembered in localStorage); becomes the host/admin's
  // conference-wide control when that lands.

  var DOTCONF_SHAPE_CHOICES = [
    { shape: 'circle', label: 'Bubbles — auto, grows with the speaker',      svg: '<circle cx="12" cy="12" r="7"/>' },
    { shape: 'rect',   label: 'Wide tiles — auto, grows with the speaker',   svg: '<rect x="3" y="7" width="18" height="10" rx="2"/>' },
    { shape: 'square', label: 'Square tiles — auto, grows with the speaker', svg: '<rect x="5" y="5" width="14" height="14" rx="2.5"/>' },
    { shape: 'split',  label: 'Split screen — fixed', showOnly: true,
      svg: '<rect x="3" y="6" width="8" height="5" rx="1"/><rect x="13" y="6" width="8" height="5" rx="1"/><rect x="3" y="13" width="8" height="5" rx="1"/><rect x="13" y="13" width="8" height="5" rx="1"/>' },
    { shape: 'full',   label: 'Full frame — fixed', showOnly: true,
      svg: '<rect x="3" y="5" width="18" height="14" rx="1"/><path d="M12 5v14M3 12h18"/>' }
  ];

  // Two groups side by side: "Follow" (the layout follows whoever speaks: bubbles,
  // wide, square, and how many speakers become tiles) and "Fixed" (split, full).
  function _dotconfBuildLayoutToggle(orchestrator) {
    if (!orchestrator || !_dotconfCanRun(orchestrator)) return null; // participants follow the host's layout
    var group = document.createElement('div');
    group.className = 'dotconf-layout-toggle';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'Layout');
    group.style.cssText = 'display:inline-flex;align-items:center;gap:6px;vertical-align:middle;';

    var sub = (label, title) => {
      var g = document.createElement('div');
      g.setAttribute('role', 'group');
      g.setAttribute('aria-label', title);
      g.title = title;
      g.style.cssText = 'display:inline-flex;align-items:center;gap:2px;height:28px;box-sizing:border-box;padding:2px;border-radius:10px;background:rgba(0,0,0,0.06);';
      var l = document.createElement('span');
      l.className = 'dotconf-layout-label';
      l.textContent = label;
      l.setAttribute('aria-hidden', 'true');
      l.style.cssText = 'font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#868e96;padding:0 6px 0 7px;';
      g.appendChild(l);
      group.appendChild(g);
      return g;
    };
    var btnCss = 'all:unset;box-sizing:border-box;height:24px;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;cursor:pointer;color:#636e72;';
    var focusRing = b => {
      b.addEventListener('focus', () => { b.style.outline = '2px solid #00b894'; b.style.outlineOffset = '1px'; });
      b.addEventListener('blur',  () => { b.style.outline = ''; });
    };

    var isShow = _dotconfIsShow(_getCurrentDotConf(orchestrator));
    var follow = sub('Auto', 'Auto — the layout changes with whoever is speaking');
    var fixed = isShow ? sub('Fixed', 'Fixed — everyone on stage keeps their place') : null;
    DOTCONF_SHAPE_CHOICES.forEach(c => {
      if (c.showOnly && !isShow) return;
      var b = document.createElement('button');
      b.type = 'button';
      b.dataset.shape = c.shape;
      b.title = c.label;
      b.setAttribute('aria-label', c.label);
      b.style.cssText = btnCss + 'width:30px;';
      b.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
        'stroke-width="2" aria-hidden="true">' + c.svg + '</svg>';
      b.onclick = function(e) {
        e.stopPropagation();
        e.preventDefault();
        _dotconfRequestLayout(orchestrator, { shape: c.shape });
      };
      focusRing(b);
      (c.showOnly ? fixed : follow).appendChild(b);
    });

    // How many speakers become tiles — part of "Follow". Not used in bubble (circle) mode.
    var sep = document.createElement('span');
    sep.style.cssText = 'width:1px;height:16px;background:rgba(0,0,0,0.12);margin:0 3px;';
    follow.appendChild(sep);
    [2, 3].forEach(k => {
      var b = document.createElement('button');
      b.type = 'button';
      b.dataset.topk = String(k);
      b.textContent = String(k);
      b.title = 'Top ' + k + ' speakers become tiles';
      b.setAttribute('aria-label', b.title);
      b.style.cssText = btnCss + 'width:24px;font-size:12px;font-weight:700;';
      b.onclick = function(e) {
        e.stopPropagation();
        e.preventDefault();
        var sh0 = _bubbleOpts.shape;
        if (sh0 === 'circle' || sh0 === 'split' || sh0 === 'full') return;
        _dotconfRequestLayout(orchestrator, { topK: k });
      };
      focusRing(b);
      follow.appendChild(b);
    });

    _syncLayoutToggle(group);
    return group;
  }

  // Highlight the active shape. With no explicit choice, show what "auto" resolves to.
  function _syncLayoutToggle(root) {
    var groups = root ? [root] : document.querySelectorAll('.dotconf-layout-toggle');
    var fixed = _bubbleOpts.shape === 'split' || _bubbleOpts.shape === 'full';
    var active = fixed ? _bubbleOpts.shape : _bubbleShape();
    var circle = active === 'circle' || fixed;   // top 2/3 doesn't apply
    groups.forEach(g => g.querySelectorAll('[role="group"]').forEach((sg, i) => {
      var mine = i === 1 ? fixed : !fixed;   // first sub-group is Follow, second is Fixed
      sg.style.background = mine ? 'rgba(76,110,245,0.12)' : 'rgba(0,0,0,0.06)';
      var lab = sg.querySelector('.dotconf-layout-label');
      if (lab) lab.style.color = mine ? '#364fc7' : '#868e96';
    }));
    groups.forEach(g => g.querySelectorAll('button').forEach(b => {
      var isK = b.dataset.topk !== undefined;
      var on  = isK ? (!circle && Number(b.dataset.topk) === _bubbleOpts.topK) : b.dataset.shape === active;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.style.background = on ? '#fff' : 'transparent';
      b.style.color      = on ? '#2d3436' : '#636e72';
      b.style.boxShadow  = on ? '0 1px 3px rgba(0,0,0,0.15)' : 'none';
      if (isK) {
        b.style.opacity = circle ? '0.35' : '1';
        b.style.cursor  = circle ? 'default' : 'pointer';
        b.setAttribute('aria-disabled', circle ? 'true' : 'false');
      }
    }));
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Show mode (phase A)
  //
  // A conference is a "call" (everyone in the call is on screen — the bubble
  // canvas) or a "show", chosen when the conference is created (its "mode"
  // field). In a show the host (later also the producer) chooses who is on
  // stage from a green room. In a show, the extension draws its own layer over
  // the canvas during the call — a framed 16:9 stage with its own video tiles —
  // so the platform's render() can't disturb a live show.
  //
  //   _showStage — ordered participant IDs on stage (server truth, stage.update)
  //   Host:   stage + green room panel (toggle rows) + hover controls.
  //           Hover controls live in a layer OUTSIDE the stage element, so a
  //           recording of the stage (Element Capture, phase D) never shows them.
  //   Guests: stage + a banner: "in the green room" / "live on stage", and a
  //           3-2-1 countdown just before they're put on (stage.cue).
  //
  // Layouts: rect / square / circle follow the speaker (bubble physics);
  //          split / full are fixed grids (equal tiles, in order of arrival).
  // ─────────────────────────────────────────────────────────────────────────────

  var SHOW_CONTEXT_BAR_H = 32;    // leave the context bar visible above the layer
  var SHOW_GREEN_W       = 250;
  var SHOW_BANNER_H      = 46;

  var _showMode   = null;         // 'call' | 'show' — from roster / SSE; null = not heard yet
  var _showStage  = [];           // participant IDs on stage, in order of arrival
  var _showSpot   = null;         // spotlighted participant (or PRES_ID): fills the stage, layout untouched
  var _showCues   = new Map();    // participantDisplayID → time they land on stage
  var _show       = null;         // live layer state while a show is on screen
  var _showOrch   = null;         // orchestrator, for role checks outside a tick

  function _dotconfIsShow(conf) {
    var m = _showMode || (conf && conf.mode) || 'call';
    return m === 'show';
  }

  function _dotconfSetShowMode(orchestrator, mode) {
    _showOrch = orchestrator || _showOrch;
    var next = mode === 'show' ? 'show' : 'call';
    var changed = _showMode !== next;
    _showMode = next;
    var conf = _getCurrentDotConf(orchestrator);
    if (conf) conf.mode = next;
    if (changed) {
      if (next === 'call') { _showStage = []; _showTeardown(); }
      _syncLayoutToggle();
      _dotconfApplyAudioRouting();
      if (typeof orchestrator.refreshContextBar === 'function') orchestrator.refreshContextBar();
      if (orchestrator._dotconfCallLive && _layoutInterval) _tickLayout(orchestrator);
    }
  }

  function _dotconfSetShowStage(orchestrator, stage) {
    _showStage = Array.isArray(stage) ? stage.slice() : [];
    _showStage.forEach(pid => _showCues.delete(pid));
    _dotconfApplyAudioRouting();
    if (_show) { _show.greenSig = ''; _show.calm = 0; _showWake(); }
    if (orchestrator && orchestrator._dotconfCallLive && _layoutInterval) _tickLayout(orchestrator);
  }

  function _dotconfOnStageCue(orchestrator, d) {
    if (!d || !d.participantDisplayID) return;
    _showCues.set(d.participantDisplayID, d.at || (Date.now() + 3000));
    if (_show) { _show.greenSig = ''; }
    if (d.participantDisplayID === _cachedMyId) _showCountdown(d.at || (Date.now() + 3000));
  }

  // Host action: put someone on stage (with a 3 s heads-up) or take them off.
  function _dotconfSetSpotlight(pid) {
    if (_showSpot === pid) return;
    _showSpot = pid;
    if (_show) { _show.greenSig = ''; _show.presSig = ''; _show.spotSig = null; _showWake(); }   // null, not '': '' is "no spotlight", so ending one would look unchanged and the pill would stay
  }

  // Spotlight someone on stage for everyone (null ends it). The server checks they're on stage.
  async function _dotconfSpotlight(orchestrator, pid) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_dotconfCanRun(orchestrator)) return;
    var was = _showSpot;
    _dotconfSetSpotlight(pid);   // feels instant; the broadcast confirms it
    try {
      await _cfApi('POST /' + conf.displayID + '/spotlight?tenantId=' + _getTenantId(orchestrator), { participantDisplayID: pid });
    } catch (e) {
      console.error('[dotconf] spotlight failed:', e);
      _dotconfSetSpotlight(was);
      _showError('Could not change the spotlight — please try again.');
    }
  }

  var DOTCONF_SPOT_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"></path></svg>';
  function _dotconfSpotButton(orchestrator, pid, name) {
    var on = _showSpot === pid;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'dcs-spot';
    b.innerHTML = DOTCONF_SPOT_SVG;
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    var label = on ? 'End the spotlight on ' + name : 'Spotlight ' + name + ' — fill the stage for everyone';
    b.setAttribute('aria-label', label);
    b.title = on ? 'End spotlight' : 'Spotlight — fill the stage';
    b.onclick = e => { e.stopPropagation(); _dotconfSpotlight(orchestrator, on ? null : pid); };
    return b;
  }

  async function _dotconfToggleStage(orchestrator, pid) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_dotconfCanRun(orchestrator)) return;
    var on = _showStage.includes(pid) || _showCues.has(pid);
    try {
      await _cfApi('POST /' + conf.displayID + '/stage?tenantId=' + _getTenantId(orchestrator),
                   { participantDisplayID: pid, onStage: !on, cue: !on && pid !== _cachedMyId && pid !== PRES_ID });
    } catch (e) {
      console.error('[dotconf] stage change failed:', e);
      _showError('Could not change the stage — please try again.');
    }
  }

  // ── Layer ─────────────────────────────────────────────────────────────────────

  function _showEnsureStyle() {
    if (document.getElementById('dotconf-show-style')) return;
    var st = document.createElement('style');
    st.id = 'dotconf-show-style';
    st.textContent = [
      '#dotconf-show [hidden]{display:none!important}',
      '#dotconf-show .dcs-self{position:absolute;right:12px;bottom:12px;z-index:4;width:200px;aspect-ratio:16/9;border-radius:10px;overflow:hidden;background:#1d2440;box-shadow:0 0 0 2px #ffd98a,0 8px 24px rgba(0,0,0,.45)}',
      '#dotconf-show .dcs-self video{width:100%;height:100%;object-fit:cover;transform:scaleX(-1);display:block}',
      '#dotconf-show .dcs-self span{position:absolute;left:8px;bottom:6px;font-size:11px;font-weight:600;color:#fff;padding:2px 8px;border-radius:999px;background:rgba(8,10,20,.7)}',
      '#dotconf-show{position:fixed;z-index:850;display:flex;gap:12px;box-sizing:border-box;padding:12px;background:#0b0e18;font-family:inherit}',
      '#dotconf-show .dcs-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px}',
      '#dotconf-show .dcs-wrap{flex:1;min-height:0;position:relative;display:flex;align-items:center;justify-content:center}',
      // isolation/flat: Element Capture (recording) needs the frame to be its own flat stacking context
      '#dotconf-show .dcs-frame{position:relative;background:#eef1f6;overflow:hidden;isolation:isolate;transform-style:flat;box-shadow:0 0 0 1px #262d45,0 16px 40px rgba(0,0,0,.45)}',
      '#dotconf-show .dcs-empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:#8a91a6;font-size:14px;text-align:center;pointer-events:none}',
      '#dotconf-show .dcs-empty b{font-size:18px;color:#5a6178;letter-spacing:.04em;text-transform:uppercase}',
      '#dotconf-show .dcs-tile{position:absolute;left:0;top:0;overflow:hidden;background:#1d2440;display:flex;align-items:center;justify-content:center;will-change:transform;box-shadow:0 6px 18px rgba(20,26,44,.18);transition:opacity .35s}',
      '#dotconf-show .dcs-tile video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}',
      '#dotconf-show .dcs-ini{font-size:28px;font-weight:700;color:#cfd5ea}',
      '#dotconf-show .dcs-nl{position:absolute;left:50%;bottom:7%;transform:translateX(-50%);z-index:2;display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:#141a2c;padding:3px 10px;border-radius:999px;background:rgba(255,255,255,.95);box-shadow:0 2px 8px rgba(0,0,0,.2);white-space:nowrap;max-width:90%;overflow:hidden;text-overflow:ellipsis;transition:opacity .3s}',
      '#dotconf-show .dcs-nl .eq{display:none;flex:none;width:11px;height:11px;background:linear-gradient(var(--acc),var(--acc)) 0 100%/3px 64% no-repeat,linear-gradient(var(--acc),var(--acc)) 4px 100%/3px 100% no-repeat,linear-gradient(var(--acc),var(--acc)) 8px 100%/3px 78% no-repeat}',
      '#dotconf-show .dcs-tile.spk .dcs-nl .eq{display:inline-block}',
      '#dotconf-show .dcs-nl b{font-weight:600;overflow:hidden;text-overflow:ellipsis}',
      '#dotconf-show .dcs-rw{position:relative}',
      '#dotconf-show .dcs-rw.has-spot .dcs-row{padding-right:44px}',
      '#dotconf-show .dcs-spot{all:unset;box-sizing:border-box;cursor:pointer;position:absolute;right:8px;top:50%;transform:translateY(-50%);width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;color:#e7eaf5;background:#1b2338}',
      '#dotconf-show .dcs-spot:hover{background:#26304b}',
      '#dotconf-show .dcs-spot[aria-pressed="true"]{background:#4fd6c4;color:#062b26}',
      '#dotconf-show .dcs-spot:focus-visible{outline:2px solid #4fd6c4;outline-offset:1px}',
      '#dotconf-show .dcs-room .dcs-spot{color:#fff;background:rgba(255,255,255,.16)}',
      '#dotconf-show .dcs-room .dcs-spot:hover{background:rgba(255,255,255,.28)}',
      '#dotconf-show .dcs-room .dcs-spot[aria-pressed="true"]{background:#fff;color:#1b7f45}',
      '#dotconf-show .dcs-room .dcs-spot:focus-visible{outline-color:#fff}',
      '#dotconf-show .dcs-spotpill{position:absolute;left:50%;top:18%;transform:translateX(-50%);pointer-events:auto;display:flex;align-items:center;gap:8px;padding:5px 6px 5px 12px;border-radius:999px;background:rgba(11,14,24,.86);color:#fff;font-size:12.5px;font-weight:600;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.3)}',
      '#dotconf-show .dcs-spotpill button{all:unset;cursor:pointer;padding:5px 12px;border-radius:999px;background:#fff;color:#141a2c;font-weight:700;font-size:12px}',
      '#dotconf-show .dcs-spotpill button:focus-visible{outline:2px solid #4fd6c4;outline-offset:2px}',
      // Phones (portrait): stage on top, the control panel underneath.
      '#dotconf-show.narrow{flex-direction:column;padding:8px;gap:8px}',
      '#dotconf-show.narrow .dcs-green{width:auto!important;flex:none}',
      // Phone: "Show controls" is the first row, folded by default; the green room stays open below it.
      '#dotconf-show .dcs-ctog{display:none}',
      '#dotconf-show.narrow .dcs-phead{order:-3;padding:0}',
      '#dotconf-show.narrow .dcs-phead h3{display:none}',
      '#dotconf-show.narrow .dcs-ctog{all:unset;box-sizing:border-box;flex:1;min-width:0;min-height:44px;display:flex;align-items:center;gap:8px;padding:0 10px;border-radius:10px;background:#1a2136;border:1px solid #2a3350;color:#e7eaf5;cursor:pointer}',
      '#dotconf-show.narrow .dcs-ctog .t{font-size:13px;font-weight:700;white-space:nowrap}',
      '#dotconf-show.narrow .dcs-ctog .s{flex:1;min-width:0;font-size:11px;color:#8d94ad;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#dotconf-show.narrow .dcs-ctog .rec{width:9px;height:9px;border-radius:50%;background:#ff4d4f;flex:none}',
      '#dotconf-show.narrow .dcs-ctog svg{flex:none;transform:rotate(-90deg);transition:transform .15s}',
      '#dotconf-show.narrow .dcs-ctog[aria-expanded="true"] svg{transform:none}',
      '#dotconf-show.narrow .dcs-ctog:focus-visible{outline:2px solid #4fd6c4}',
      '#dotconf-show.narrow .dcs-phead .dcs-kit{margin-left:6px;flex:none}',
      '#dotconf-show .dcs-crec{display:none}',
      '#dotconf-show.narrow .dcs-crec:not(:empty){display:flex;align-items:center;margin-left:6px;flex:none}',
      '#dotconf-show.narrow .dcs-crec button{all:unset;box-sizing:border-box;cursor:pointer;min-height:44px;display:inline-flex;align-items:center;gap:7px;padding:0 12px;border-radius:10px;font-size:13px;font-weight:700}',
      '#dotconf-show.narrow .dcs-crec .go{background:#3a1418;color:#ffc9c9;box-shadow:inset 0 0 0 1px #6b1d24}',
      '#dotconf-show.narrow .dcs-crec .stop{background:#e03131;color:#fff}',
      '#dotconf-show.narrow .dcs-crec .go.off{opacity:.55}',
      '#dotconf-show.narrow .dcs-crec .stop:disabled{opacity:.7;cursor:default}',
      '#dotconf-show.narrow .dcs-crec button:focus-visible{outline:2px solid #4fd6c4}',
      '#dotconf-show.narrow .dcs-crec .live{display:inline-flex;align-items:center;gap:6px;padding:0 10px;min-height:44px;border-radius:10px;background:rgba(224,49,49,.16);color:#ffb3b6;font-size:12px;font-weight:700;letter-spacing:.06em}',
      '#dotconf-show.narrow .dcs-crec i{width:9px;height:9px;border-radius:50%;background:#ff4d4f;flex:none}',
      '#dotconf-show.narrow .dcs-recbox,#dotconf-show.narrow .dcs-cuebox,#dotconf-show.narrow .dcs-pres,#dotconf-show.narrow .dcs-gfxbox{order:-2;display:none}',
      '#dotconf-show.narrow.ctl-open .dcs-recbox:not(:empty),#dotconf-show.narrow.ctl-open .dcs-cuebox:not(:empty),#dotconf-show.narrow.ctl-open .dcs-pres:not(:empty){display:block}',
      '#dotconf-show.narrow.ctl-open .dcs-gfxbox:not(:empty){display:flex}',
      '#dotconf-show.narrow .dcs-gfxbox.paused{display:flex;order:-2}',   /* paused stays in sight on a phone */
      '#dotconf-show.narrow .dcs-room{order:-1;flex:none;min-height:0}',
      '#dotconf-show.narrow .dcs-room .dcs-list{flex:none}',
      // Host's empty-stage note: the one thing in the frame while nothing's on
      '#dotconf-show .dcs-hint{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(340px,86%);box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center;color:#1b2140}',
      '#dotconf-show .dcs-hint .ic{width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:#fff;color:#2f9e44;box-shadow:0 0 0 1px rgba(27,33,64,.08),0 6px 18px rgba(27,33,64,.10);margin-bottom:4px}',
      '#dotconf-show .dcs-hint b{font-size:15px;font-weight:700;letter-spacing:.01em}',
      '#dotconf-show .dcs-hint span{font-size:12.5px;line-height:1.45;color:#5b6283}',
      '#dotconf-show.stage-dark .dcs-hint{color:#fff}',
      '#dotconf-show.stage-dark .dcs-hint span{color:rgba(255,255,255,.72)}',
      // While the stage is empty and nothing is recording, the host's own copy of the
      // frame goes quiet — guests still see the full slate, and a recording does too.
      '.dcs-frame.dcs-quiet .dcs-slate{opacity:0}',
      '.dcs-frame.dcs-quiet>.dcs-hdr,.dcs-frame.dcs-quiet>.dcs-ftr,.dcs-frame.dcs-quiet>.dcs-gfx{opacity:.08}',
      // Dark set: fading would show the pale page behind the band — dim it instead
      '.dcs-frame.dcs-quiet.dcs-dark>.dcs-hdr,.dcs-frame.dcs-quiet.dcs-dark>.dcs-ftr{opacity:1;filter:grayscale(1) brightness(.2)}',
      '.dcs-frame>.dcs-hdr,.dcs-frame>.dcs-ftr{transition:opacity .4s,filter .4s}',
      // Recording an empty stage: the slate is on (it's being recorded), so the note
      // drops to a small pill at the bottom instead of covering it.
      '#dotconf-show .dcs-hint.low{top:auto;bottom:14%;transform:translateX(-50%);width:auto;max-width:90%;flex-direction:row;gap:8px;padding:6px 14px 6px 6px;border-radius:999px;background:#fff;box-shadow:0 4px 14px rgba(0,0,0,.18);text-align:left;white-space:nowrap}',
      '#dotconf-show .dcs-hint.low .ic{width:26px;height:26px;margin:0;box-shadow:none;background:#ebfbee}',
      '#dotconf-show .dcs-hint.low .ic svg{width:15px;height:15px}',
      '#dotconf-show .dcs-hint.low b{font-size:12.5px}',
      '#dotconf-show .dcs-hint.low span{display:none}',
      '#dotconf-show.stage-dark .dcs-hint.low{color:#1b2140}',
      '.dcs-frame .dcs-slate,.dcs-frame>.dcs-hdr,.dcs-frame>.dcs-ftr,.dcs-frame>.dcs-gfx{transition:opacity .4s}',
      '#dotconf-show .dcs-ctl{position:absolute;pointer-events:none;z-index:5}',
      '#dotconf-show .dcs-hover{position:absolute;display:none;border:2px dashed #4fd6c4;border-radius:10px;justify-content:center;align-items:flex-start}',
      '#dotconf-show .dcs-hover span{transform:translateY(-120%);font-size:11px;font-weight:600;color:#062b26;background:#4fd6c4;padding:3px 8px;border-radius:6px;white-space:nowrap}',
      '#dotconf-show .dcs-banner{flex:none;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;border-radius:12px;font-size:13px}',
      '#dotconf-show .dcs-banner b{text-transform:uppercase;letter-spacing:.05em}',
      '#dotconf-show .dcs-banner.green{background:#2a2410;border:1px solid #5c4a14;color:#ffd98a}',
      '#dotconf-show .dcs-banner.live{background:#2a1013;border:1px solid #6b1d24;color:#ffb3b6}',
      '#dotconf-show .dcs-count{position:absolute;inset:0;z-index:6;display:none;flex-direction:column;align-items:center;justify-content:center;gap:6px;background:rgba(8,10,20,.6);color:#fff;font-size:20px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}',
      '#dotconf-show .dcs-count big{font-size:64px;line-height:1}',
      '#dotconf-show .dcs-green{flex:none;display:flex;flex-direction:column;background:#121828;border:1px solid #252d45;border-radius:14px;color:#e7eaf5;overflow:hidden}',
      '#dotconf-show .dcs-green h3{margin:0;padding:12px 14px 4px;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8d94ad}',
      '#dotconf-show .dcs-green p{margin:0;padding:0 14px 8px;font-size:11px;color:#5d6684;line-height:1.45}',
      '#dotconf-show .dcs-list{overflow:auto;padding:0 8px 10px;display:flex;flex-direction:column;gap:4px}',
      '#dotconf-show .dcs-row{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:7px 8px;border-radius:10px;cursor:pointer;width:100%}',
      '#dotconf-show .dcs-row:hover{background:#171e31}',
      '#dotconf-show .dcs-row:focus-visible{outline:2px solid #4fd6c4}',
      '#dotconf-show .dcs-row.on{background:rgba(79,214,196,.08);box-shadow:inset 3px 0 0 #4fd6c4}',
      '#dotconf-show .dcs-row[aria-disabled="true"]{cursor:default;opacity:.45}',
      '#dotconf-show .dcs-av{width:36px;height:36px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:12px;color:#fff;background:#2a3350 center/cover;box-shadow:0 0 0 2px #323b58}',
      '#dotconf-show .dcs-row.on .dcs-av{box-shadow:0 0 0 2px #4fd6c4}',
      '#dotconf-show .dcs-nm{font-size:13px;font-weight:600}',
      '#dotconf-show .dcs-st{font-size:11px;color:#8d94ad}',
      '#dotconf-show .dcs-go{margin-left:auto;flex:none;font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#4fd6c4;opacity:0}',
      '#dotconf-show .dcs-row:hover .dcs-go,#dotconf-show .dcs-row.on .dcs-go,#dotconf-show .dcs-row.cue .dcs-go{opacity:1}',
      '#dotconf-show .dcs-row.cue .dcs-go{color:#ffb35c}',
      // Presentation tile + tray
      '#dotconf-show .dcs-ptile{background:#000}',
      '#dotconf-show .dcs-ptile video{object-fit:contain}',
      '#dotconf-show .dcs-pres{flex:none;padding:0 8px 8px;margin-bottom:6px;border-bottom:1px solid #252d45}',
      '#dotconf-show .dcs-prow .dcs-av{border-radius:10px;background:#2d2556;color:#d0bfff;font-size:14px}',
      '#dotconf-show .dcs-thumbs{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;padding:4px 2px 6px;max-height:156px;overflow:auto}',
      '#dotconf-show .dcs-th{all:unset;box-sizing:border-box;position:relative;aspect-ratio:16/9;border-radius:6px;background:#0b0f1c center/cover no-repeat;' +
        'box-shadow:0 0 0 1px #2a3350;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;font-size:10px;color:#8d94ad;overflow:hidden;text-align:center}',
      '#dotconf-show .dcs-th:hover{box-shadow:0 0 0 1px #4fd6c4}',
      '#dotconf-show .dcs-th.cur{box-shadow:0 0 0 2px #4fd6c4}',
      '#dotconf-show .dcs-th:focus-visible{outline:2px solid #4fd6c4}',
      '#dotconf-show .dcs-th i{position:absolute;right:3px;bottom:3px;font-style:normal;font-size:9px;font-weight:700;padding:1px 4px;border-radius:4px;background:rgba(8,10,20,.8);color:#fff}',
      '#dotconf-show .dcs-th .x{position:absolute;top:2px;right:2px;width:16px;height:16px;border-radius:50%;background:rgba(8,10,20,.85);color:#fff;font-size:11px;line-height:16px;text-align:center;display:none}',
      '#dotconf-show .dcs-th:hover .x,#dotconf-show .dcs-th:focus-visible .x{display:block}',
      '#dotconf-show .dcs-th.add{background:none;box-shadow:inset 0 0 0 1px #3a4466;color:#b0b8d4}',
      '#dotconf-show .dcs-th.add b{font-size:16px;line-height:1;color:#d0bfff}',
      '#dotconf-show .dcs-th.add:hover{box-shadow:inset 0 0 0 1px #4fd6c4}',
      '#dotconf-show .dcs-pctl{display:flex;align-items:center;gap:4px;padding:0 2px;font-size:11px;color:#8d94ad}',
      '#dotconf-show .dcs-pctl button{all:unset;cursor:pointer;padding:4px 8px;border-radius:6px;background:#1b2338;color:#e7eaf5;font-weight:600;font-size:11px}',
      '#dotconf-show .dcs-pctl button:hover{background:#26304b}',
      '#dotconf-show .dcs-pctl button[disabled]{opacity:.35;cursor:default}',
      '#dotconf-show .dcs-pctl .stop{margin-left:auto;background:#3a1418;color:#ffb3b6}',
      '#dotconf-show .dcs-pctl .stop:hover{background:#4d1a20}',
      '#dotconf-show .dcs-plink{display:flex;gap:4px;padding:0 2px 6px}',
      '#dotconf-show .dcs-plink input{flex:1;min-width:0;box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid #2a3350;background:#0b0f1c;color:#e7eaf5;font-size:11.5px;outline:none}',
      '#dotconf-show .dcs-plink input:focus{border-color:#4fd6c4}',
      '#dotconf-show .dcs-plink button{all:unset;cursor:pointer;padding:5px 9px;border-radius:6px;background:#1b2338;color:#e7eaf5;font-weight:600;font-size:11px}',
      '#dotconf-show .dcs-plink button.go{background:#4fd6c4;color:#062b26}',
      '#dotconf-show .dcs-th.add.hint{box-shadow:inset 0 0 0 2px #4fd6c4;color:#e7eaf5;animation:dcsHint 1.4s ease-in-out infinite}',
      '@keyframes dcsHint{50%{background:rgba(79,214,196,.14)}}',
      '@media (prefers-reduced-motion:reduce){#dotconf-show .dcs-th.add.hint{animation:none}}',
      '#dotconf-show .dcs-yth{display:flex;gap:6px;align-items:flex-start;margin:0 2px 6px;padding:7px 8px;border-radius:8px;background:rgba(79,214,196,.08);border:1px solid rgba(79,214,196,.35);color:#cfeee9;font-size:11px;line-height:1.45}',
      '#dotconf-show .dcs-yth b{color:#fff}',
      '#dotconf-show .dcs-yth button{all:unset;cursor:pointer;flex:none;color:#8d94ad;font-size:13px;line-height:1;padding:0 2px}',
      '#dotconf-show .dcs-nudge{display:flex;gap:6px;align-items:flex-start;margin:2px 2px 8px;padding:7px 8px;border-radius:8px;background:#2a2410;border:1px solid #5c4a14;color:#ffd98a;font-size:11px;line-height:1.45}',
      '#dotconf-show .dcs-nudge button{all:unset;cursor:pointer;flex:none;color:#b8a46a;font-size:13px;line-height:1;padding:0 2px}',
      // Recording
      '#dotconf-show .dcs-pills{position:absolute;top:10px;right:10px;display:flex;flex-direction:column;align-items:flex-end;gap:6px}',
      '#dotconf-show .dcs-recpill{font-size:11px;font-weight:700;letter-spacing:.08em;color:#fff;background:#e03131;padding:4px 10px;border-radius:999px;box-shadow:0 2px 10px rgba(0,0,0,.35)}',
      '#dotconf-show .dcs-recpill.flash{font-size:14px;padding:8px 16px;letter-spacing:.04em}',
      '#dotconf-show .dcs-reccount{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;background:rgba(8,10,20,.55);color:#fff;font-size:18px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}',
      '#dotconf-show .dcs-reccount big{font-size:72px;line-height:1;color:#ff6b6b}',
      '#dotconf-show .dcs-recbox{flex:none;padding:0 8px 8px;margin-bottom:6px;border-bottom:1px solid #252d45}',
      '#dotconf-show .dcs-rtop{display:flex;align-items:center;gap:8px;min-height:30px;font-size:12px;color:#e7eaf5}',
      '#dotconf-show .dcs-rtop b{letter-spacing:.06em;color:#ff8787}',
      '#dotconf-show .dcs-rclock{font-variant-numeric:tabular-nums;color:#c4c9db;font-size:11.5px}',
      '#dotconf-show .dcs-rdot{width:9px;height:9px;border-radius:50%;background:#ff4d4f;flex:none;animation:dcsRec 1.2s ease-in-out infinite}',
      '#dotconf-show .dcs-rdot.idle,#dotconf-show .dcs-rbtn.go .dcs-rdot{animation:none}',
      '@keyframes dcsRec{50%{opacity:.25}}',
      '@media (prefers-reduced-motion:reduce){#dotconf-show .dcs-rdot{animation:none}}',
      '#dotconf-show .dcs-rbtn{all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:8px;font-size:12px;font-weight:700;background:#1b2338;color:#e7eaf5}',
      '#dotconf-show .dcs-rbtn:hover{background:#26304b}',
      '#dotconf-show .dcs-rbtn.go{background:#3a1418;color:#ffc9c9;box-shadow:inset 0 0 0 1px #6b1d24}',
      '#dotconf-show .dcs-rbtn.go:hover{background:#4d1a20}',
      '#dotconf-show .dcs-rbtn.stop{margin-left:auto;background:#e03131;color:#fff}',
      '#dotconf-show .dcs-rbtn[disabled]{opacity:.45;cursor:default}',
      '#dotconf-show .dcs-rbtn:focus-visible{outline:2px solid #4fd6c4}',
      '#dotconf-show .dcs-rhint{font-size:10.5px;color:#6b7491;margin-left:auto;text-align:right}',
      '#dotconf-show .dcs-rrow{display:flex;align-items:center;gap:4px;padding:5px 2px 0;font-size:11px;color:#8d94ad}',
      '#dotconf-show .dcs-rrow .t{flex:1;min-width:0;display:flex;flex-direction:column}',
      '#dotconf-show .dcs-rrow .t b{color:#c4c9db;font-weight:600}',
      '#dotconf-show .dcs-rrow button{all:unset;cursor:pointer;padding:3px 7px;border-radius:6px;background:#1b2338;color:#e7eaf5;font-weight:700;font-size:11px}',
      '#dotconf-show .dcs-rrow button:hover{background:#26304b}',
      '#dotconf-show .dcs-rrow button.armed{background:#e03131;color:#fff}',
      // Producer: cue cards and "producer is talking"
      '#dotconf-show .dcs-ptalk{font-size:11.5px;font-weight:700;color:#062b26;background:#4fd6c4;padding:4px 10px;border-radius:999px;box-shadow:0 2px 10px rgba(0,0,0,.3)}',
      '#dotconf-show .dcs-cue{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);pointer-events:auto;min-width:220px;max-width:70%;padding:12px 40px 12px 16px;border-radius:12px;background:#fff8db;color:#3d2e00;box-shadow:0 10px 30px rgba(0,0,0,.45);border:2px solid #f0c419}',
      '#dotconf-show .dcs-cue.in{animation:dcsCue .35s ease-out}',
      '@keyframes dcsCue{from{transform:translate(-50%,16px);opacity:0}to{transform:translate(-50%,0);opacity:1}}',
      '@media (prefers-reduced-motion:reduce){#dotconf-show .dcs-cue.in{animation:none}}',
      '#dotconf-show .dcs-cue .f{font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#8a6d00}',
      '#dotconf-show .dcs-cue .t{font-size:18px;font-weight:700;line-height:1.3;margin-top:2px}',
      '#dotconf-show .dcs-cue button{all:unset;cursor:pointer;position:absolute;top:8px;right:10px;font-size:16px;color:#8a6d00}',
      '#dotconf-show .dcs-cuebox{flex:none;padding:0 8px 8px;margin-bottom:6px;border-bottom:1px solid #252d45;display:flex;flex-direction:column;gap:6px}',
      '#dotconf-show .dcs-cuehead{all:unset;cursor:pointer;display:flex;justify-content:space-between;padding:4px 2px;font-size:12px;font-weight:700;color:#e7eaf5}',
      '#dotconf-show .dcs-cuehead:focus-visible{outline:2px solid #4fd6c4}',
      '#dotconf-show .dcs-cuebox select,#dotconf-show .dcs-cueform input{box-sizing:border-box;width:100%;padding:6px 8px;border-radius:6px;border:1px solid #2a3350;background:#0b0f1c;color:#e7eaf5;font-size:11.5px}',
      '#dotconf-show .dcs-cuechips{display:flex;flex-wrap:wrap;gap:4px}',
      '#dotconf-show .dcs-cuechips button,#dotconf-show .dcs-cueform button{all:unset;cursor:pointer;padding:4px 8px;border-radius:999px;background:#2a2410;color:#ffd98a;font-size:11px;font-weight:600;border:1px solid #5c4a14}',
      '#dotconf-show .dcs-cuechips button:hover,#dotconf-show .dcs-cueform button:hover{background:#3a3214}',
      '#dotconf-show .dcs-cueform{display:flex;gap:4px}',
      '#dotconf-show .dcs-cueform button{flex:none;border-radius:6px}',
      '#dotconf-show .dcs-phint{font-size:10.5px;color:#5d6684;padding:2px 2px 0;line-height:1.4}',
      // Panel: dark, with each control in its own card; the people sit in the green room.
      '#dotconf-show .dcs-green{padding:8px;gap:8px;overflow-y:auto}',
      '#dotconf-show .dcs-phead{display:flex;align-items:center;justify-content:space-between;padding:2px 2px 0 4px}',
      '#dotconf-show .dcs-phead h3{padding:4px 0}',
      '#dotconf-show .dcs-gfxbox{flex:none;margin:0;padding:6px 10px;border:1px solid #2a3350;border-radius:12px;background:#1a2136;display:flex;flex-wrap:wrap;align-items:center;column-gap:8px;row-gap:2px;color:#e7eaf5}',
      '#dotconf-show .dcs-gfxbox:empty{display:none}',
      '#dotconf-show .dcs-gfxbox.off .g-open b{color:#8d94ad}',
      '#dotconf-show .g-setup{all:unset;cursor:pointer;flex:none;padding:5px 10px;border-radius:8px;background:#1b2338;color:#b197fc;font-size:11.5px;font-weight:700}',
      '#dotconf-show .g-setup:hover{background:#26304b}',
      '#dotconf-show .g-setup:focus-visible{outline:2px solid #4fd6c4;outline-offset:2px}',
      '#dotconf-show .dcs-gfxbox.paused{background:rgba(232,89,12,.14);border-color:rgba(232,89,12,.45)}',
      '#dotconf-show .g-open{all:unset;cursor:pointer;flex:1;min-width:0;min-height:30px;display:flex;align-items:center;gap:8px;font-size:12px}',
      '#dotconf-show .g-open b{font-weight:700}',
      '#dotconf-show .g-open span{color:#8d94ad;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#dotconf-show .g-open:hover span{color:#e7eaf5;text-decoration:underline}',
      '#dotconf-show .g-open:focus-visible,#dotconf-show .g-sw:focus-visible{outline:2px solid #4fd6c4;outline-offset:2px;border-radius:6px}',
      '#dotconf-show .g-sub{order:3;flex-basis:100%;font-size:10.5px;color:#ffc078;padding-bottom:2px}',
      '#dotconf-show .g-sw{all:unset;cursor:pointer;flex:none;width:36px;height:20px;border-radius:999px;background:#323b58;position:relative}',
      '#dotconf-show .g-sw::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .2s}',
      '#dotconf-show .g-sw[aria-checked="true"]{background:#e8590c}',
      '#dotconf-show .g-sw[aria-checked="true"]::after{transform:translateX(16px)}',
      '#dotconf-show .dcs-recbox,#dotconf-show .dcs-cuebox,#dotconf-show .dcs-pres{flex:none;margin:0;padding:8px 10px;border:1px solid #2a3350;border-bottom:1px solid #2a3350;border-radius:12px;background:#1a2136}',
      '#dotconf-show .dcs-recbox:empty,#dotconf-show .dcs-cuebox:empty,#dotconf-show .dcs-pres:empty{display:none}',
      '#dotconf-show .dcs-room{flex:1;min-height:120px;display:flex;flex-direction:column;border-radius:12px;background:#1b7f45;border:1px solid #2b9a5a;color:#fff;overflow:hidden}',
      '#dotconf-show .dcs-room h3{padding:10px 12px 2px;color:#fff}',
      '#dotconf-show .dcs-room p{padding:0 12px 8px;color:#dcf5e5}',
      '#dotconf-show .dcs-room .dcs-list{flex:1;min-height:0;padding:0 6px 8px}',
      '#dotconf-show .dcs-room .dcs-st{color:#dcf5e5}',
      '#dotconf-show .dcs-room .dcs-go{color:#fff}',
      '#dotconf-show .dcs-room .dcs-row:hover{background:rgba(255,255,255,.12)}',
      '#dotconf-show .dcs-room .dcs-row.on{background:rgba(255,255,255,.2);box-shadow:inset 3px 0 0 #fff}',
      '#dotconf-show .dcs-room .dcs-row:focus-visible{outline:2px solid #fff}',
      '#dotconf-show .dcs-room .dcs-row[aria-disabled="true"],#dotconf-show .dcs-room .dcs-row.off{opacity:.6}',
      '#dotconf-show .dcs-room .dcs-av{background-color:#146236;box-shadow:0 0 0 2px #4fb27a}',
      // Talking in the green room: a ring the host can see even though they can't hear it
      '#dotconf-show .dcs-room .dcs-av{transition:box-shadow .15s}',
      '#dotconf-show .dcs-room .dcs-av.talk{box-shadow:0 0 0 2px #b2f2bb,0 0 0 6px rgba(178,242,187,.45)}',
      '#dotconf-show .dcs-room .dcs-row.on .dcs-av{box-shadow:0 0 0 2px #fff}',
      '#dotconf-show .dcs-banner.green{background:#1b7f45;border:1px solid #2b9a5a;color:#fff}',
      // A guest waiting off stage sits in a green room — literally; back to dark once live
      '#dotconf-show{transition:background-color .5s}',
      // Studio green (the chroma-key green); the note sits under the stage, where a waiting guest is looking
      '#dotconf-show.in-green{background:#00b140}',
      // The note floats over the bottom of the stage: inside it on desktop, overhanging on a phone
      '#dotconf-show.in-green .dcs-banner{position:absolute;z-index:6;box-sizing:border-box;flex-direction:column;align-items:flex-start;gap:4px;padding:14px 18px 15px;border:1px solid rgba(255,255,255,.14);border-radius:16px;' +
        'background:rgba(8,60,31,.86);-webkit-backdrop-filter:blur(12px) saturate(1.3);backdrop-filter:blur(12px) saturate(1.3);color:#fff;box-shadow:0 14px 36px rgba(0,30,12,.38);transition:opacity .3s}',
      '#dotconf-show.in-green .dcs-banner>b{display:flex;align-items:center;gap:8px}',
      '#dotconf-show.in-green .dcs-banner>b::before{content:"";width:8px;height:8px;border-radius:50%;background:#69db7c;box-shadow:0 0 0 0 rgba(105,219,124,.6);animation:dcs-gr 2.4s ease-out infinite}',
      '@keyframes dcs-gr{0%{box-shadow:0 0 0 0 rgba(105,219,124,.55)}70%,100%{box-shadow:0 0 0 7px rgba(105,219,124,0)}}',
      // Someone's on stage: just the title and who's with you, so the show stays visible
      '#dotconf-show.in-green .dcs-banner.compact{flex-direction:row;flex-wrap:wrap;align-items:center;gap:6px 12px;padding:7px 8px 7px 14px;border-radius:999px}',
      '#dotconf-show.in-green .dcs-banner.compact>span{display:none}',
      '#dotconf-show.in-green .dcs-banner.compact>b{font-size:12.5px}',
      '#dotconf-show.in-green .dcs-banner.compact .dcs-with{margin-top:0}',
      '#dotconf-show.in-green .dcs-banner.compact .dcs-with[hidden]~*,#dotconf-show.in-green .dcs-banner.compact:has(.dcs-with[hidden]){padding-right:14px}',
      '#dotconf-show.in-green .dcs-banner.sm{padding:11px 13px 12px}',
      '#dotconf-show.in-green .dcs-banner.sm>b{font-size:13.5px}',
      '#dotconf-show.in-green .dcs-banner.sm>span{font-size:12px;line-height:1.4}',
      // Who else is waiting with you (guest view)
      '#dotconf-show .dcs-with{display:flex;flex-wrap:wrap;gap:6px;margin-top:7px}',
      '#dotconf-show .dcs-with[hidden]{display:none}',
      '#dotconf-show .dcs-chip{display:flex;align-items:center;gap:6px;padding:2px 9px 2px 2px;border-radius:999px;background:rgba(255,255,255,.12);font-size:12px;font-weight:600;color:#fff}',
      '#dotconf-show .dcs-chip i{width:22px;height:22px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-style:normal;font-size:9.5px;font-weight:700;color:#fff;background:#2a3350 center/cover;transition:box-shadow .15s}',
      '#dotconf-show .dcs-chip.talk i{box-shadow:0 0 0 2px #b2f2bb,0 0 0 5px rgba(178,242,187,.4)}',
      '#dotconf-show .dcs-chip em{font-style:normal;font-weight:500;opacity:.7}',
      '#dotconf-show .dcs-banner.sm .dcs-chip{font-size:11px}',
      // Big green room: the rest as overlapping faces, still one row
      '#dotconf-show .dcs-with{flex-wrap:nowrap;align-items:center;overflow:hidden}',
      '#dotconf-show .dcs-pile{display:flex;align-items:center;padding-left:6px}',
      '#dotconf-show .dcs-pile i{width:22px;height:22px;margin-left:-6px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-style:normal;font-size:9px;font-weight:700;color:#fff;background:#2a3350 center/cover;box-shadow:0 0 0 2px rgba(8,60,31,.95);transition:box-shadow .15s}',
      '#dotconf-show .dcs-pile i.talk{box-shadow:0 0 0 2px #b2f2bb,0 0 0 5px rgba(178,242,187,.4);position:relative;z-index:1}',
      '#dotconf-show .dcs-pile b{margin-left:6px;font-size:11.5px;font-weight:600;color:rgba(255,255,255,.8);white-space:nowrap}',
      '#dotconf-show.in-green .dcs-banner>b{font-size:14.5px;letter-spacing:.01em}',
      '#dotconf-show.in-green .dcs-banner>span{font-size:13px;line-height:1.45;color:rgba(255,255,255,.86)}',
      '#dotconf-show .dcs-banner.green b{color:#fff}'
    ].join('\n');
    document.head.appendChild(st);
  }

  function _showMount(orchestrator) {
    if (_show) return _show;
    _showEnsureStyle();
    var isHost = _dotconfCanRun(orchestrator);
    var root = document.createElement('div');
    root.id = 'dotconf-show';
    root.innerHTML =
      '<div class="dcs-main">' +
        '<div class="dcs-banner" hidden></div>' +
        '<div class="dcs-wrap">' +
          '<div class="dcs-frame"><div class="dcs-stage"><div class="dcs-empty"></div></div></div>' +
          '<div class="dcs-ctl"><div class="dcs-hover"><span></span></div>' +
            '<div class="dcs-pills"><div class="dcs-recpill" hidden>● REC</div>' +
            '<div class="dcs-ptalk" hidden>🎧 Producer is talking</div></div>' +
            '<div class="dcs-cue" hidden role="status" aria-live="assertive"><div class="f"></div><div class="t"></div><button type="button" aria-label="Dismiss">×</button></div>' +
            '<div class="dcs-reccount" hidden><span>Recording in</span><big>3</big></div></div>' +
          '<div class="dcs-count"><span>You’re going on stage</span><big>3</big></div>' +
          '<div class="dcs-self" hidden><video autoplay playsinline muted></video><span>You</span></div>' +
        '</div>' +
      '</div>' +
      // Control panel: Recording, Cue card and Presentation as cards on the dark
      // panel, and the green room itself (the people) in studio green below them.
      (isHost ? '<aside class="dcs-green" aria-label="Show controls"><div class="dcs-phead"><h3>Show controls</h3>' +
        '<button type="button" class="dcs-ctog" aria-expanded="false" aria-controls="dcs-ctl-cards"><span class="t">Show controls</span>' +
        '<span class="s">Cue cards · graphics · presentation</span>' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"></path></svg></button>' +
        '<div class="dcs-crec"></div>' +
        '<button type="button" class="dcs-kit" style="all:unset;cursor:pointer;font-size:11px;font-weight:600;color:#b197fc;padding:4px 6px;border-radius:6px;">Brand kit</button></div>' +
        '<div class="dcs-recbox"></div>' +
        '<div class="dcs-cuebox"></div>' +
        '<div class="dcs-gfxbox"></div>' +
        '<div class="dcs-pres"></div>' +
        '<section class="dcs-room" aria-label="Green room"><h3>Green room</h3>' +
        '<p>Click someone to put them on stage or take them off. People off stage hear the show but aren’t heard.</p>' +
        '<div class="dcs-list"></div>' +
        '</section></aside>' : '');
    document.body.appendChild(root);
    _brandEnsureStyle();

    _show = {
      orch: orchestrator, isHost: isHost, root: root,
      banner: root.querySelector('.dcs-banner'), wrap: root.querySelector('.dcs-wrap'),
      frame: root.querySelector('.dcs-frame'), stage: root.querySelector('.dcs-stage'),
      empty: root.querySelector('.dcs-empty'), ctl: root.querySelector('.dcs-ctl'),
      hoverBox: root.querySelector('.dcs-hover'), count: root.querySelector('.dcs-count'),
      green: root.querySelector('.dcs-green'), list: root.querySelector('.dcs-list'),
      self: root.querySelector('.dcs-self'), selfTrackId: null,
      tiles: new Map(), hover: null, raf: null, last: 0, calm: 0, fill: 0.44,
      greenSig: '', bannerSig: '', W: 0, H: 0,
      pres: null, presBox: root.querySelector('.dcs-pres'), presSig: '',
      recBox: root.querySelector('.dcs-recbox'), recPill: root.querySelector('.dcs-recpill'),
      recCount: root.querySelector('.dcs-reccount'),
      cue: root.querySelector('.dcs-cue'), ptalk: root.querySelector('.dcs-ptalk'),
      cueBox: root.querySelector('.dcs-cuebox'), cueOpen: _dotconfIAmProducer(orchestrator), cueSig: ''
    };
    _show.cue.querySelector('button').onclick = () => { _show.cue.hidden = true; };
    _rec.sig = '';
    _brandApply(_show.frame, _brandEffective(_getCurrentDotConf(orchestrator)));
    _show.gfxBox = root.querySelector('.dcs-gfxbox');
    _dotconfRenderGfxCard(_show);
    _gfxEnsureTimer();
    _dotconfLoadBrand(orchestrator);
    if (isHost) {
      _pres.orch = orchestrator;
      document.addEventListener('keydown', _presOnKey);
      var pconf = _getCurrentDotConf(orchestrator);
      if (pconf) _presLoad(pconf.displayID);
      root.querySelector('.dcs-kit').onclick = () => _dotconfOpenBrandKit(orchestrator);
      var ctog = root.querySelector('.dcs-ctog');
      ctog.onclick = () => {
        var open = !root.classList.contains('ctl-open');
        root.classList.toggle('ctl-open', open);
        ctog.setAttribute('aria-expanded', open ? 'true' : 'false');
      };
    }
    window.addEventListener('resize', _showWake);
    _showPlace();
    _showWake();
    return _show;
  }

  function _showTeardown() {
    if (!_show) return;
    if (_show.raf) cancelAnimationFrame(_show.raf);
    _show.tiles.forEach(t => { var v = t.el.querySelector('video'); if (v) v.srcObject = null; });
    var sv = _show.self && _show.self.querySelector('video'); if (sv) sv.srcObject = null;
    if (_show.pres) { var pv0 = _show.pres.el.querySelector('video'); if (pv0) pv0.srcObject = null; }
    _show.root.remove();
    window.removeEventListener('resize', _showWake);
    document.removeEventListener('keydown', _presOnKey);
    clearInterval(_showCountdownTimer);
    clearInterval(_gfxTimer); _gfxTimer = null;
    _show = null;
  }

  // Cover the canvas (below the context bar); size the 16:9 frame to fit.
  function _showPlace() {
    var canvas = document.getElementById('canvas-area');
    if (!canvas || !_show) return;
    var r = canvas.getBoundingClientRect();
    var s = _show.root.style;
    s.left = r.left + 'px';
    s.top = (r.top + SHOW_CONTEXT_BAR_H) + 'px';
    s.width = r.width + 'px';
    s.height = Math.max(120, r.height - SHOW_CONTEXT_BAR_H) + 'px';
    var rootH = Math.max(120, r.height - SHOW_CONTEXT_BAR_H);
    // Portrait phone: the panel goes in the bottom third, under the stage; it scrolls.
    var narrow = !!_show.green && r.width < 700 && rootH > r.width;
    _show.root.classList.toggle('narrow', narrow);
    // Call controls (mic, camera, leave): on a phone they sit just above the panel, not over it.
    if (_controlsBarEl) {
      var gr = narrow && _show.green.getBoundingClientRect();
      _controlsBarEl.style.bottom = narrow && gr && gr.height ? Math.round(window.innerHeight - gr.top + 10) + 'px' : '24px';
    }
    if (_show.green) {
      if (narrow) {
        var panelH = Math.max(160, rootH / 3);
        _show.green.style.width = '';
        _show.green.style.height = Math.round(panelH) + 'px';
      } else {
        _show.green.style.height = '';
        _show.green.style.width = Math.min(SHOW_GREEN_W, Math.max(170, r.width * 0.3)) + 'px';
      }
    }

    var under = _show.root.classList.contains('in-green');
    // Guest on a portrait phone: the call controls are always on screen there, so keep
    // the bottom clear for them and put the stage at the top (the self view then sits
    // just above the controls instead of under them).
    var guestPhone = !_show.green && r.width < 700 && rootH > r.width;
    var barH = _controlsBarEl ? (_controlsBarEl.offsetHeight || 56) : 0;
    _show.root.style.paddingBottom = guestPhone && barH ? (barH + 24 + 10) + 'px' : '';
    // ...and the stage (with the green room card hanging off it) centred in the space
    // between the top bar and the self view.
    var selfH = guestPhone && !_show.self.hidden ? (_show.self.offsetHeight || 113) + 12 + 12 : 0;
    var cardHang = guestPhone && under ? Math.round((_show.banner.offsetHeight || 110) * 0.55) : 0;
    _show.wrap.style.paddingBottom = guestPhone ? (selfH + cardHang) + 'px' : '';
    _show.wrap.style.boxSizing = guestPhone ? 'border-box' : '';
    var wr = _show.wrap.getBoundingClientRect();
    if (guestPhone) wr = { left: wr.left, top: wr.top, width: wr.width, height: Math.max(80, wr.height - selfH - cardHang) };
    var fw = Math.min(wr.width, wr.height * 16 / 9), fh = fw * 9 / 16;
    _show.frame.style.width = fw + 'px';
    _show.frame.style.height = fh + 'px';
    _show.frame.style.setProperty('--fh', fh + 'px');
    _show.W = _show.stage.clientWidth || fw; _show.H = _show.stage.clientHeight || fh;
    // the control layer sits exactly over the frame, but outside it
    var fr = _show.frame.getBoundingClientRect();
    Object.assign(_show.ctl.style, { left: (fr.left - wr.left) + 'px', top: (fr.top - wr.top) + 'px', width: fw + 'px', height: fh + 'px' });

    // A guest's green room note floats over the bottom of the stage. Desktop: inside
    // it, clear of the footer band. Phone: wider, overhanging the stage's bottom edge.
    var bs = _show.banner.style;
    if (!under) { bs.left = bs.top = bs.width = bs.maxWidth = ''; _show.banner.classList.remove('sm'); }
    else {
      var phone = fw < 520;
      _show.banner.classList.toggle('sm', phone);
      var rr = _show.root.getBoundingClientRect();
      var compact = _show.banner.classList.contains('compact');
      bs.maxWidth = (fw - 16) + 'px';
      bs.width = compact ? 'auto' : (phone ? fw - 16 : Math.min(fw - 48, 620)) + 'px';
      var w = _show.banner.offsetWidth || fw * 0.6;
      bs.left = (fr.left - rr.left + (fw - w) / 2) + 'px';
      var bh = _show.banner.offsetHeight || 80;
      var top = phone ? fr.bottom - Math.min(bh * 0.45, fh * 0.3)       // overhang
                      : fr.bottom - bh - Math.max(fh * 0.12, 24);      // above the footer band
      bs.top = (top - rr.top) + 'px';
    }
  }

  function _showWake() {
    if (!_show) return;
    _show.calm = 0;
    if (!_show.raf) { _show.last = 0; _show.raf = requestAnimationFrame(_showFrame); }
  }

  // ── Per-tick update (from _tickLayout, every 200 ms) ──────────────────────────
  // Returns the participants whose video this screen needs.
  function _showTick(orchestrator, conf, s) {
    _showOrch = orchestrator;
    var sh = _showMount(orchestrator);
    var liveIds = new Set(s.live.map(p => p.displayID));
    _showCues.forEach((at, pid) => { if (at < s.now - 2500) { _showCues.delete(pid); sh.greenSig = ''; } }); // stale cue
    var byId = {};
    (conf.participants || []).forEach(p => { byId[p.displayID] = p; });

    // Tiles: everyone on stage who is actually in the call.
    var onStage = _showStage.filter(pid => liveIds.has(pid));
    var homes = _dotconfHomeAngles(conf.participants, null);
    onStage.forEach((pid, idx) => {
      var t = sh.tiles.get(pid);
      if (!t) {
        t = _showCreateTile(sh, pid, byId[pid], homes.get(pid) || 0);
        sh.tiles.set(pid, t);
        if (sh.ready) _brandLowerThird(sh.frame, (byId[pid] && byId[pid].name) || '', (byId[pid] && byId[pid].title) || '');
      }
      t.seq = idx;
      t.name = (byId[pid] && byId[pid].name) || '';
      var confirmed = !!_speakingConfirmed[pid];
      var dtu = t.lastUpd ? s.now - t.lastUpd : 0;
      t.lastUpd = s.now;
      if (confirmed) t.lastSpoke = s.now;
      t.recent = confirmed ? 1 : t.recent * Math.pow(0.5, dtu / 2500);
      t.holding = !!t.lastSpoke && (s.now - t.lastSpoke) < BUBBLE_SHRINK_HOLD_MS;
      t.speaking = confirmed || t.holding;
      t.tcf = s.confirmingSet.has(pid)
        ? Math.min(1, (s.now - (_speakingStarted[pid] || s.now)) / CONFIRM_MS,
                      (_speechHeardTicks[pid] || 0) / SPEECH_CONFIRM_TICKS)
        : 0;
      _showTileLook(sh, t, pid);
    });
    sh.tiles.forEach((t, pid) => {
      if (!onStage.includes(pid)) {
        sh.tiles.delete(pid);
        if (sh.hover && sh.hover.el === t.el) sh.hover = null;
        var v = t.el.querySelector('video'); if (v) v.srcObject = null;
        t.el.style.opacity = '0';
        setTimeout(() => t.el.remove(), 350);
      }
    });

    // Presentation: whatever is being shared (the host's tray, or a guest's screen),
    // once the host has put it on stage.
    var presStream = _myScreen ? ((_myScreen.stream === _pres.stream && _pres.view) || _myScreen.stream)
                               : (_screenRecv && _activeShare ? _screenRecv.stream : null);
    var presOn = _showStage.includes(PRES_ID) && !!presStream;
    if (presOn && !sh.pres) sh.pres = _showCreatePres(sh);
    if (sh.pres) {
      var pt = sh.pres, pvid = pt.el.querySelector('video');
      if (!presOn) {
        sh.pres = null;
        if (sh.hover && sh.hover.el === pt.el) sh.hover = null;
        pvid.srcObject = null;
        pt.el.style.opacity = '0';
        setTimeout(() => pt.el.remove(), 350);
      } else {
        if (pvid.srcObject !== presStream) pvid.srcObject = presStream;
        pvid.muted = !!_myScreen;   // the presenter hears it locally already; everyone else hears it from the tile
      }
    }
    if (sh.isHost) {
      if (!_myScreen && _pres.index >= 0 && !_pres.starting) _presReset();   // the share ended elsewhere
      // A video off stage pauses (nobody would see it); it carries on when it's back on.
      var presStaged = _showStage.includes(PRES_ID);
      if (_pres.media && _pres.index >= 0) {
        if (!presStaged && !_pres.media.paused) { _pres.media.pause(); _pres.pausedByStage = true; }
        else if (presStaged && _pres.pausedByStage) { _pres.pausedByStage = false; _pres.media.play().catch(() => {}); }
      }
      var psig = [presOn ? 1 : 0, _showStage.includes(PRES_ID) ? 1 : 0, _activeShare ? _activeShare.participantDisplayID : '',
        _myScreen ? 1 : 0, _pres.index, _pres.busy, _pres.items.length, _pres.media && !_pres.media.paused ? 1 : 0, _showSpot || ''].join('|');
      if (psig !== sh.presSig) { sh.presSig = psig; _presRenderTray(); }
    }

    _recTick(sh, onStage, byId, presOn);

    sh.ready = true;   // after the first tick, new arrivals get a name banner (not everyone already on stage)

    // My own camera while I'm off stage (on stage I see myself in my tile).
    _showSelfPreview(sh, liveIds.has(_cachedMyId) && !_showStage.includes(_cachedMyId) && !_dotconfIAmProducer(orchestrator));
    _dotconfProducerTalking(sh, conf);
    if (sh.isHost) _dotconfRenderCueComposer(sh);
    if (sh.isHost) _dotconfRenderGfxCard(sh);   // cheap: rebuilds only when something changed

    // Empty stage: the show's slate in the frame (it's what guests and the recording
    // see). The host's instruction sits in the control layer, outside the frame.
    var stageEmpty = onStage.length === 0 && !sh.pres;
    var hasSlate = !!sh.stage.querySelector(':scope > .dcs-slate');
    sh.stage.classList.toggle('is-empty', stageEmpty && hasSlate);
    sh.empty.hidden = !stageEmpty || hasSlate;
    if (!sh.empty.hidden) sh.empty.innerHTML = '<b>The show will start soon</b>';
    if (sh.isHost) {
      var spotName = _showSpot === PRES_ID ? 'the presentation' : (_showSpot && byId[_showSpot] ? (byId[_showSpot].name || 'Someone') : '');
      var spotLive = !!_showSpot && (_showSpot === PRES_ID ? !!sh.pres : onStage.includes(_showSpot));
      var spotSig = spotLive ? _showSpot + ':' + spotName : '';
      if (spotSig !== sh.spotSig) {
        sh.spotSig = spotSig;
        if (!sh.spotPill) {
          sh.spotPill = document.createElement('div');
          sh.spotPill.className = 'dcs-spotpill';
          sh.spotPill.innerHTML = DOTCONF_SPOT_SVG + '<span></span><button type="button">End spotlight</button>';
          sh.spotPill.querySelector('button').onclick = () => _dotconfSpotlight(orchestrator, null);
          sh.ctl.appendChild(sh.spotPill);
        }
        sh.spotPill.hidden = !spotLive;
        sh.spotPill.querySelector('span').textContent = 'Spotlight on ' + spotName;
      }
      if (!sh.hint) {
        sh.hint = document.createElement('div');
        sh.hint.className = 'dcs-hint';
        sh.hint.innerHTML =
          '<div class="ic"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/><path d="M16 9h5M18.5 6.5 21 9l-2.5 2.5"/></svg></div>' +
          '<b>The stage is empty</b><span>Bring people on from the green room, or put the presentation on.</span>';
        sh.ctl.appendChild(sh.hint);
      }
      sh.hint.hidden = !stageEmpty;
      // Quiet the slate on the host's screen — except while recording, since the
      // recording is taken from this very frame.
      sh.frame.classList.toggle('dcs-quiet', stageEmpty && !_recServer.active);
      sh.hint.classList.toggle('low', !!_recServer.active);
      sh.root.classList.toggle('stage-dark', sh.frame.classList.contains('dcs-dark'));
    }

    // Guest banner
    if (!sh.isHost) {
      var meOn = _showStage.includes(_cachedMyId);
      // Off stage you're heard by everyone else off stage — hosts too, unless they're on stage.
      var sig = meOn ? 'live' : 'green';
      if (sig !== sh.bannerSig) {
        sh.bannerSig = sig;
        sh.banner.hidden = false;
        sh.banner.className = 'dcs-banner ' + sig;
        sh.root.classList.toggle('in-green', !meOn);
        _showPlace();
        sh.banner.innerHTML = meOn
          ? '<b>● You’re live on stage</b><span>Everyone in the show can see and hear you.</span>'
          : '<b>You’re in the green room</b><span>Be ready — the host can bring you on stage any time. ' +
            'The host can hear you when they’re in the green room, but not while they’re on stage.</span>' +
            '<div class="dcs-with" hidden></div>';
        sh.withSig = null;
        _showPlace();
      }
    }
    if (!sh.isHost && !_showStage.includes(_cachedMyId)) {
      var compact = onStage.length > 0 || !!sh.pres;
      if (sh.banner.classList.contains('compact') !== compact) { sh.banner.classList.toggle('compact', compact); _showPlace(); }
      _showRenderWithYou(sh, s, byId, orchestrator);
    }


    // Green room (host)
    if (sh.isHost) _showRenderGreen(sh, conf, liveIds, byId, s.hostDisplayID);
    if (sh.isHost && sh.greenAv) {
      // Any sound that sounds like speech (not only the sustained talk that grows a
      // bubble): a quick "hello?" should show, so a dead mic is obvious before stage.
      sh.greenAv.forEach((av, pid) => {
        var talk = pid !== _cachedMyId && !_showStage.includes(pid) && !!_speakingStarted[pid];
        if (av.classList.contains('talk') !== talk) av.classList.toggle('talk', talk);
      });
    }

    _showWake();

    // Video this screen needs: everyone on stage; the host also sees the green room.
    var ids = new Set(onStage);
    if (sh.isHost) liveIds.forEach(id => { if (!_dotconfIsProducerPid(orchestrator, id)) ids.add(id); });   // producers have no video
    return { ids: ids, full: new Set(onStage) };
  }

  // Shown on this screen only, beside the stage — never part of the stage or a recording.
  function _showSelfPreview(sh, show) {
    var track = show && _localStream && !_cameraOff ? _localStream.getVideoTracks()[0] : null;
    if (sh.self.hidden !== !track) { sh.self.hidden = !track; _showPlace(); }   // the phone layout makes room for it
    var v = sh.self.querySelector('video');
    if (!track) { if (sh.selfTrackId) { v.srcObject = null; sh.selfTrackId = null; } return; }
    if (sh.selfTrackId !== track.id) { v.srcObject = new MediaStream([track]); sh.selfTrackId = track.id; }
  }

  // Clicking a stage tile takes it off stage. With a mouse, hovering has already said
  // so ("Send to green room"); a touch screen has no hover, so the first tap only
  // says what a second tap will do — a stray touch mid-show shouldn't pull anyone off.
  function _showTileTap(sh, el, armedLabel, act) {
    el.addEventListener('pointerdown', e => { el._dcsPointer = e.pointerType; });
    el.onclick = () => {
      if (el._dcsPointer !== 'touch' && el._dcsPointer !== 'pen') return act();
      var now = Date.now();
      if (sh.armed === el && now - sh.armedAt < 3000) {
        sh.armed = null; clearTimeout(sh.armTimer);
        if (sh.hover && sh.hover.el === el) sh.hover = null;
        _showWake();
        return act();
      }
      sh.armed = el; sh.armedAt = now;
      sh.hover = { el: el, label: armedLabel };
      clearTimeout(sh.armTimer);
      sh.armTimer = setTimeout(() => {
        if (sh.armed !== el) return;
        sh.armed = null;
        if (sh.hover && sh.hover.el === el) sh.hover = null;
        _showWake();
      }, 3000);
      _showWake();
    };
  }

  function _showCreateTile(sh, pid, p, home) {
    var el = document.createElement('div');
    el.className = 'dcs-tile';
    el.style.opacity = '0';
    el.innerHTML = '<span class="dcs-ini"></span><span class="dcs-nl"><i class="eq" aria-hidden="true"></i><b></b></span>';
    var name = (p && p.name) || '';
    el.querySelector('.dcs-ini').textContent = name.split(' ').map(x => x[0] || '').join('').slice(0, 2).toUpperCase();
    el.querySelector('.dcs-nl b').textContent = name.split(' ')[0] + (pid === _cachedMyId ? ' (You)' : '');
    if (sh.isHost) {
      el.style.cursor = 'pointer';
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-label', 'Send ' + name + ' to the green room');
      _showTileTap(sh, el, 'Tap again to send to green room', () => _dotconfToggleStage(sh.orch, pid));
      el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); _dotconfToggleStage(sh.orch, pid); } };
      el.onmouseenter = () => { sh.hover = { el: el, label: 'Send to green room' }; _showWake(); };
      el.onmouseleave = () => { if (sh.hover && sh.hover.el === el) sh.hover = null; _showWake(); };
    }
    sh.stage.appendChild(el);
    requestAnimationFrame(() => { el.style.opacity = '1'; });
    var W = sh.W || 800, H = sh.H || 450;
    return {
      el: el, pid: pid, home: home, seq: 0,
      x: W / 2 + Math.cos(home) * W * 0.28, y: H / 2 + Math.sin(home) * H * 0.28,   // appear at own spot, grow in place
      vx: 0, vy: 0, hw: 8, hh: 8, w: 0.15, m: 0, cf: 0, tcf: 0,
      recent: 0, lastSpoke: 0, lastUpd: 0, speaking: false, holding: false, trackId: null
    };
  }

  function _showCreatePres(sh) {
    var el = document.createElement('div');
    el.className = 'dcs-tile dcs-ptile';
    el.style.opacity = '0';
    el.innerHTML = '<video autoplay playsinline></video>';
    if (sh.isHost) {
      el.style.cursor = 'pointer';
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.setAttribute('aria-label', 'Take the presentation off stage');
      _showTileTap(sh, el, 'Tap again to take off stage', () => _dotconfToggleStage(sh.orch, PRES_ID));
      el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); _dotconfToggleStage(sh.orch, PRES_ID); } };
      el.onmouseenter = () => { sh.hover = { el: el, label: 'Take off stage' }; _showWake(); };
      el.onmouseleave = () => { if (sh.hover && sh.hover.el === el) sh.hover = null; _showWake(); };
    }
    sh.stage.appendChild(el);
    requestAnimationFrame(() => { el.style.opacity = '1'; });
    var W = sh.W || 800, H = sh.H || 450;
    return { el: el, pres: true, x: W / 2, y: H / 2, hw: W * 0.2, hh: H * 0.2, vx: 0, vy: 0, m: 1, cf: 0 };
  }

  // Video or initials for a tile; only touches srcObject when the track changes.
  function _showTileLook(sh, t, pid) {
    var track = null;
    if (pid === _cachedMyId) {
      track = _localStream && !_cameraOff ? _localStream.getVideoTracks()[0] : null;
    } else {
      var r = _roster[pid];
      var cam = (_mediaState[pid] || {}).cameraOff;
      var entry = r && r.videoTrackId ? _tracks[r.videoTrackId] : null;
      track = !cam && entry && entry.mediaStreamTrack && entry.mediaStreamTrack.readyState !== 'ended' ? entry.mediaStreamTrack : null;
    }
    var v = t.el.querySelector('video');
    if (track) {
      if (!v) {
        v = document.createElement('video');
        v.autoplay = true; v.playsInline = true; v.muted = true;   // audio is played separately
        t.el.insertBefore(v, t.el.firstChild);
      }
      if (t.trackId !== track.id) { v.srcObject = new MediaStream([track]); t.trackId = track.id; }
    } else if (v) {
      v.srcObject = null; v.remove(); t.trackId = null;
    }
  }

  function _showRenderGreen(sh, conf, liveIds, byId, hostDisplayID) {
    var people = (conf.participants || []).filter(p => !p.isProducer);
    var sig = (_showSpot || '') + '#' + people.map(p => p.displayID + ':' + (liveIds.has(p.displayID) ? 1 : 0) + ':' +
      (_showStage.includes(p.displayID) ? 1 : 0) + ':' + (_showCues.has(p.displayID) ? 1 : 0) + ':' + (p.name || '')).join('|');
    if (sig === sh.greenSig) return;
    sh.greenSig = sig;
    // Where each row was, so moved rows can slide to their new place (on/off stage)
    var before = new Map();
    sh.list.querySelectorAll(':scope > .dcs-rw').forEach(r => before.set(r.dataset.pid, r.getBoundingClientRect().top));
    sh.list.innerHTML = '';
    sh.greenAv = new Map();
    // Waiting in the green room first (who's next is what the host looks for, and on a
    // phone only the top few rows show), then on stage, then people not in the call.
    var rank = p => liveIds.has(p.displayID) ? (_showStage.includes(p.displayID) ? 1 : 0) : 2;
    people.slice().sort((a, b) => rank(a) - rank(b)).forEach(p => {
      var pid = p.displayID, inCall = liveIds.has(pid), on = _showStage.includes(pid), cue = _showCues.has(pid);
      var row = document.createElement('button');
      row.type = 'button';
      row.className = 'dcs-row' + (on ? ' on' : '') + (cue ? ' cue' : '');
      if (!inCall) row.setAttribute('aria-disabled', 'true');
      else row.setAttribute('aria-pressed', on ? 'true' : 'false');
      var name = p.name || 'Unnamed';
      var initials = name.split(' ').map(x => x[0] || '').join('').slice(0, 2).toUpperCase();
      var frozen = _frozenFrames && _frozenFrames[pid];
      var colour = _dotconfNameColor(name) || '#2a3350';
      row.innerHTML = '<div class="dcs-av"></div><div><div class="dcs-nm"></div><div class="dcs-st"></div></div><span class="dcs-go"></span>';
      var av = row.querySelector('.dcs-av');
      if (inCall) sh.greenAv.set(pid, av);
      if (frozen) av.style.backgroundImage = 'url(' + frozen + ')'; else { av.textContent = initials; av.style.backgroundColor = colour; }
      row.querySelector('.dcs-nm').textContent = name + (pid === _cachedMyId ? ' (You)' : '');
      row.querySelector('.dcs-st').textContent = !inCall
        ? (p.presenceState === 'left' ? 'Left the call' : 'Not in the call yet')
        : (pid === hostDisplayID ? 'Host' : (p.title || 'In the call'));
      row.querySelector('.dcs-go').textContent = !inCall ? '' : cue ? 'Going on…' : on ? 'On stage' : 'To stage';
      if (inCall) row.onclick = () => _dotconfToggleStage(sh.orch, pid);
      var wrapRow = document.createElement('div');
      wrapRow.className = 'dcs-rw';
      wrapRow.dataset.pid = pid;
      wrapRow.appendChild(row);
      if (inCall && on) { wrapRow.classList.add('has-spot'); wrapRow.appendChild(_dotconfSpotButton(sh.orch, pid, name)); }
      if (_showSpot === pid) row.querySelector('.dcs-go').textContent = 'Spotlight';
      sh.list.appendChild(wrapRow);
    });
    // Slide: start each moved row at its old spot, then let it glide to the new one.
    var still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (before.size && !still) {
      sh.list.querySelectorAll(':scope > .dcs-rw').forEach(r => {
        var was = before.get(r.dataset.pid);
        if (was == null) return;
        var dy = was - r.getBoundingClientRect().top;
        if (Math.abs(dy) < 2) return;
        r.style.transition = 'none';
        r.style.transform = 'translateY(' + dy + 'px)';
        r.style.position = 'relative';
        r.style.zIndex = dy < 0 ? '2' : '1';   // the row that moved on top of others stays above them
        r.getBoundingClientRect();             // commit the start position
        r.style.transition = 'transform .38s cubic-bezier(.2,.8,.2,1)';
        r.style.transform = '';
        setTimeout(() => { r.style.transition = ''; r.style.zIndex = ''; }, 420);
      });
    }
  }

  // Guest view: chips for everyone else waiting in the green room right now, with the
  // same talk ring the host sees — voices you hear get a face. Producers aren't listed.
  function _showRenderWithYou(sh, s, byId, orchestrator) {
    var box = sh.banner.querySelector('.dcs-with');
    if (!box) return;
    var people = s.live.filter(p => p.displayID !== _cachedMyId && !_showStage.includes(p.displayID) &&
                                    !_dotconfIsProducerPid(orchestrator, p.displayID));
    var isHostPid = pid => pid === s.hostDisplayID || _dotconfRoleOf(orchestrator, pid) === 'host';
    var sig = (sh.banner.classList.contains('sm') ? 's' : 'l') + '#' + people.map(p => p.displayID + ':' + (p.name || '')).join('|');
    if (sig !== sh.withSig) {
      sh.withSig = sig;
      box.innerHTML = '';
      sh.withChips = new Map();
      var sorted = people.slice().sort((a, b) => (isHostPid(b.displayID) ? 1 : 0) - (isHostPid(a.displayID) ? 1 : 0));
      // One row, always: a few with names, the rest as faces. Fewer names on a phone.
      var named = sh.banner.classList.contains('sm') ? 2 : 5;
      if (sorted.length <= named + 1) named = sorted.length;   // don't pile up a single face
      var face = (p, el) => {
        var name = p.name || 'Guest';
        var frozen = _frozenFrames && _frozenFrames[p.displayID];
        if (frozen) el.style.backgroundImage = 'url(' + frozen + ')';
        else { el.textContent = name.split(' ').map(x => x[0] || '').join('').slice(0, 2).toUpperCase(); el.style.backgroundColor = _dotconfNameColor(name) || '#2a3350'; }
      };
      sorted.slice(0, named).forEach(p => {
        var name = p.name || 'Guest';
        var chip = document.createElement('span');
        chip.className = 'dcs-chip';
        chip.title = name;
        chip.innerHTML = '<i></i><span></span>';
        face(p, chip.querySelector('i'));
        chip.querySelector('span').textContent = name.split(' ')[0];
        if (isHostPid(p.displayID)) { var em = document.createElement('em'); em.textContent = 'host'; chip.appendChild(em); }
        box.appendChild(chip);
        sh.withChips.set(p.displayID, chip);
      });
      var rest = sorted.slice(named);
      if (rest.length) {
        var pile = document.createElement('span');
        pile.className = 'dcs-pile';
        rest.slice(0, 4).forEach(p => {
          var f = document.createElement('i');
          f.title = p.name || 'Guest';
          face(p, f);
          pile.appendChild(f);
          sh.withChips.set(p.displayID, f);
        });
        if (rest.length > 4) {
          var more = document.createElement('b');
          more.textContent = '+' + (rest.length - 4);
          pile.appendChild(more);
        }
        box.appendChild(pile);
      }
      box.hidden = people.length === 0;
      _showPlace();
    }
    if (sh.withChips) sh.withChips.forEach((chip, pid) => {
      var talk = !!_speakingStarted[pid];
      if (chip.classList.contains('talk') !== talk) chip.classList.toggle('talk', talk);
    });
  }

  var _showCountdownTimer = null;
  function _showCountdownCancel() {
    clearInterval(_showCountdownTimer);
    if (_show) _show.count.style.display = 'none';
  }
  function _showCountdown(at) {
    if (!_show) return;
    var box = _show.count, num = box.querySelector('big');
    clearInterval(_showCountdownTimer);
    var paint = () => {
      var left = Math.ceil((at - Date.now()) / 1000);
      if (left <= 0) { clearInterval(_showCountdownTimer); box.style.display = 'none'; return; }
      num.textContent = String(left);
      box.style.display = 'flex';
    };
    paint();
    _showCountdownTimer = setInterval(paint, 200);
  }

  // ── Animation frame: lay out the tiles ───────────────────────────────────────
  function _showFrame(ts) {
    var sh = _show;
    if (!sh) return;
    sh.raf = null;
    var dt = sh.last ? Math.min(50, ts - sh.last) : 16.7;
    sh.last = ts;
    var f = dt / 16.7;
    _showPlace();
    var W = sh.W, H = sh.H;
    if (!W || !H) { sh.raf = requestAnimationFrame(_showFrame); return; }

    var people = Array.from(sh.tiles.values()).sort((a, b) => a.seq - b.seq);
    var tiles = sh.pres ? people.concat([sh.pres]) : people;
    var shape = _bubbleOpts.shape || 'rect';
    var moved = 0;
    var prev = tiles.map(t => [t.x, t.y, t.hw, t.hh]);

    // Spotlight: one tile fills the stage, the rest shrink away; the layout setting is untouched.
    var spotT = _showSpot === PRES_ID ? sh.pres : (_showSpot ? sh.tiles.get(_showSpot) : null);
    var follow = !spotT && !sh.pres && shape !== 'split' && shape !== 'full';
    sh.stage.classList.toggle('follow', follow);

    if (spotT) {
      _showSpotLayout(spotT, tiles, W, H, f);
    } else if (sh.pres) {
      _showPresLayout(sh.pres, people, W, H, f);   // presentation big, people in a column beside it
    } else if (shape === 'split' || shape === 'full') {
      _showGrid(people, W, H, f, shape === 'full');
    } else {
      _showBubbles(people, W, H, f, shape);
    }

    tiles.forEach((t, i) => {
      var p = prev[i];
      moved = Math.max(moved, Math.abs(t.x - p[0]), Math.abs(t.y - p[1]), Math.abs(t.hw - p[2]), Math.abs(t.hh - p[3]));
      var s = t.el.style;
      s.width = (2 * t.hw).toFixed(1) + 'px';
      s.height = (2 * t.hh).toFixed(1) + 'px';
      s.transform = 'translate3d(' + (t.x - t.hw).toFixed(1) + 'px,' + (t.y - t.hh).toFixed(1) + 'px,0)';
      var square = spotT ? t === spotT : (shape === 'full' && !sh.pres);
      var gone = !!spotT && t !== spotT;
      if (gone || t.spotHidden) {   // only while a spotlight is on, or just ended
        t.spotHidden = gone;
        t.el.style.opacity = gone ? '0' : '1';
        t.el.style.pointerEvents = gone ? 'none' : '';
      }
      s.borderRadius = square ? '0px'
        : (t.pres || sh.pres) ? (Math.min(W, H) * 0.014).toFixed(1) + 'px'
        : _lerp(Math.min(t.hw, t.hh), Math.min(W, H) * 0.02, t.m).toFixed(1) + 'px';
      // The speaker gets an accent ring and glow (the "about to grow" glow comes first).
      var spk = !t.pres && t.speaking;
      s.boxShadow = square ? 'none'
        : t.cf > 0.01 ? '0 0 ' + (8 + t.cf * 28).toFixed(1) + 'px ' + (t.cf * 4).toFixed(1) + 'px rgba(' + BUBBLE_GLOW_RGB + ',' + (t.cf * 0.75).toFixed(2) + ')'
        : spk ? '0 0 0 3px var(--acc),0 0 0 9px color-mix(in srgb,var(--acc) 24%,transparent),0 18px 40px rgba(20,26,44,.28)'
        : '0 10px 26px rgba(20,26,44,.22)';
      if (t.el.classList.contains('spk') !== spk) t.el.classList.toggle('spk', spk);
      var nl = t.el.querySelector('.dcs-nl');
      if (nl) nl.style.opacity = t.hh < 26 ? '0' : '1';
    });

    // Key light: glides to the loudest speaker in follow mode, stays put when nobody talks.
    var key = sh.stage.querySelector(':scope > .dcs-key');
    if (key) {
      var lead = follow ? people.filter(t => t.speaking).sort((a, b) => b.w - a.w)[0] : null;
      key.classList.toggle('on', !!lead);
      if (lead && (!sh.keyAt || Math.hypot(lead.x - sh.keyAt[0], lead.y - sh.keyAt[1]) > 6)) {
        var first = !sh.keyAt;
        sh.keyAt = [lead.x, lead.y];
        if (first) key.style.transition = 'none';   // first light: appear in place, don't fly in from the corner
        key.style.transform = 'translate(' + lead.x.toFixed(0) + 'px,' + lead.y.toFixed(0) + 'px)';
        if (first) { void key.offsetWidth; key.style.transition = ''; }
      }
    }

    // Hover control — drawn in the control layer, not on the stage.
    var hb = sh.hoverBox;
    if (sh.hover && sh.hover.el.isConnected) {
      var fr = sh.frame.getBoundingClientRect(), r = sh.hover.el.getBoundingClientRect();
      Object.assign(hb.style, { display: 'flex', left: (r.left - fr.left - 4) + 'px', top: (r.top - fr.top - 4) + 'px',
        width: (r.width + 8) + 'px', height: (r.height + 8) + 'px' });
      hb.querySelector('span').textContent = sh.hover.label;
    } else hb.style.display = 'none';

    sh.calm = moved < 0.08 ? sh.calm + 1 : 0;
    if (sh.calm < 30 || sh.hover) sh.raf = requestAnimationFrame(_showFrame);
  }

  function _showSpotLayout(spot, tiles, W, H, f) {
    var e = 1 - Math.pow(0.82, f);
    tiles.forEach(t => {
      t.cf += (0 - t.cf) * e;
      var full = t === spot;
      var tx = full ? W / 2 : t.x, ty = full ? H / 2 : t.y;
      var hw = full ? W / 2 : Math.max(1, t.hw * 0.6), hh = full ? H / 2 : Math.max(1, t.hh * 0.6);
      t.x += (tx - t.x) * e; t.y += (ty - t.y) * e;
      t.hw += (hw - t.hw) * e; t.hh += (hh - t.hh) * e;
      t.m += (1 - t.m) * e; t.vx = t.vy = 0;
    });
  }

  // Speaker-following layouts (bubble physics, as in the call canvas).
  function _showBubbles(tiles, W, H, f, shape) {
    var tf = _bubbleTileF(shape);
    var big = 0;
    var speakers = tiles.filter(t => t.speaking).length;
    big = speakers <= 1 ? BUBBLE_WEIGHT.solo : speakers === 2 ? BUBBLE_WEIGHT.duo : BUBBLE_WEIGHT.trio;
    var K = shape === 'circle' ? 0 : _bubbleOpts.topK;
    tiles.forEach(t => {
      t.tw = t.speaking ? big : BUBBLE_WEIGHT.live + t.recent * BUBBLE_WEIGHT.recent;
      t.w += (t.tw - t.w) * (1 - Math.pow(t.tw < t.w ? 1 - BUBBLE_SHRINK_EASE : 0.94, f));
      t.cf += (t.tcf - t.cf) * (1 - Math.pow(0.8, f));
    });
    tiles.slice().sort((a, b) => b.w - a.w).forEach((t, i) => {
      var want = i < K ? 1 : 0;
      t.m += (want - t.m) * (1 - Math.pow(0.91, f));
    });
    // Animated graphics float over the stage edges: keep bubbles clear of them.
    var anim = _show && _show.frame && _show.frame.classList.contains('dcs-anim');
    var G = Math.max(10, Math.min(W, H) * 0.03), pad = anim ? Math.min(W, H) * 0.1 : 8;
    var sum = tiles.reduce((a, t) => a + Math.PI * t.w, 0) || 1;
    var k = Math.sqrt(_show.fill * W * H / sum);
    var cx = W / 2, cy = H / 2;
    tiles.forEach(t => {
      var ex = _lerp(1, tf[0], t.m), ey = _lerp(1, tf[1], t.m);
      var r = Math.min(k * Math.sqrt(t.w), (Math.min(W, H) / 2 - pad) / Math.max(ex, ey));
      t.hw = r * ex; t.hh = r * ey;
      t.vx += (cx - t.x) * 0.002 * f; t.vy += (cy - t.y) * 0.002 * f;
      var nd = Math.hypot((t.x - cx) / W, (t.y - cy) / H);
      t.vx += (cx + Math.cos(t.home) * nd * W - t.x) * BUBBLE_HOME_PULL * f;
      t.vy += (cy + Math.sin(t.home) * nd * H - t.y) * BUBBLE_HOME_PULL * f;
      t.vx *= 0.78; t.vy *= 0.78; t.x += t.vx * f; t.y += t.vy * f;
    });
    var resid = 0, L = tiles.length;
    for (var it = 0; it < 6; it++) {
      resid = 0;
      for (var a = 0; a < L; a++) for (var b = a + 1; b < L; b++) {
        resid += it % 2 ? _bubbleCollide(tiles[L - 1 - a], tiles[L - 1 - b], G) : _bubbleCollide(tiles[a], tiles[b], G);
      }
      tiles.forEach(t => { t.x = _clampN(t.x, t.hw + pad, W - t.hw - pad); t.y = _clampN(t.y, t.hh + pad, H - t.hh - pad); });
    }
    if (resid > 1) _show.fill = Math.max(0.2, _show.fill - 0.004 * f);
    else _show.fill = Math.min(0.44, _show.fill + 0.0015 * f);
  }

  // Presentation on stage: it takes the big 16:9 area; people stack in a column
  // on the right (sized to fit). With nobody else on stage it fills the stage.
  function _showPresLayout(pres, tiles, W, H, f) {
    var e = 1 - Math.pow(0.82, f);
    var place = (t, tx, ty, hw, hh) => {
      t.x += (tx - t.x) * e; t.y += (ty - t.y) * e;
      t.hw += (hw - t.hw) * e; t.hh += (hh - t.hh) * e;
      t.m += (1 - t.m) * e; t.vx = t.vy = 0;
    };
    tiles.forEach(t => { t.cf += (0 - t.cf) * e; });
    var G = Math.max(8, Math.min(W, H) * 0.025), n = tiles.length;
    var cw = 0, th = 0;
    if (n) {
      cw = W * 0.22; th = cw * 9 / 16;
      if (n * th + (n + 1) * G > H) { th = (H - (n + 1) * G) / n; cw = th * 16 / 9; }
    }
    var areaW = W - 2 * G - (n ? cw + G : 0), areaH = H - 2 * G;
    var pw = Math.min(areaW, areaH * 16 / 9), ph = pw * 9 / 16;
    place(pres, G + areaW / 2, H / 2, pw / 2, ph / 2);
    var y0 = (H - (n * th + (n - 1) * G)) / 2;
    tiles.forEach((t, i) => place(t, W - G - cw / 2, y0 + i * (th + G) + th / 2, cw / 2, th / 2));
  }

  // Fixed layouts. Split: equal 16:9 tiles with gaps. Full: edge to edge, rows
  // balanced so tiles stay close to 16:9 (5 people → 3 + 2).
  function _showGrid(tiles, W, H, f, full) {
    var n = tiles.length;
    if (!n) return;
    var e = 1 - Math.pow(0.82, f);
    tiles.forEach(t => { t.cf += (0 - t.cf) * e; });
    var place = (t, tx, ty, hw, hh) => {
      t.x += (tx - t.x) * e; t.y += (ty - t.y) * e;
      t.hw += (hw - t.hw) * e; t.hh += (hh - t.hh) * e;
      t.m += (1 - t.m) * e; t.vx = t.vy = 0;
    };
    if (full) {
      var counts = r => { var base = Math.floor(n / r), extra = n % r; return Array.from({ length: r }, (_, i) => base + (i < extra ? 1 : 0)); };
      var rows = 1, best = Infinity;
      for (var r = 1; r <= n; r++) {
        var cost = Math.max.apply(null, counts(r).map(c => Math.abs(Math.log((W / c) / (H / r) / (16 / 9)))));
        if (cost < best - 1e-9) { best = cost; rows = r; }
      }
      var per = counts(rows), ch = H / rows, i = 0;
      per.forEach((c, row) => {
        var cw = W / c;
        for (var col = 0; col < c; col++, i++) place(tiles[i], cw * col + cw / 2, ch * row + ch / 2, cw / 2 - 1, ch / 2 - 1);
      });
      return;
    }
    var G = Math.max(8, Math.min(W, H) * 0.02), bestW = 0, cols = 1, rowsN = 1;
    for (var c2 = 1; c2 <= n; c2++) {
      var rr = Math.ceil(n / c2), tw = Math.min((W - G * (c2 + 1)) / c2, ((H - G * (rr + 1)) / rr) * 16 / 9);
      if (tw > bestW) { bestW = tw; cols = c2; rowsN = rr; }
    }
    var th = bestW * 9 / 16, gridH = rowsN * th + (rowsN - 1) * G, y0 = (H - gridH) / 2;
    tiles.forEach((t, idx) => {
      var row = Math.floor(idx / cols), inRow = row === rowsN - 1 ? n - row * cols : cols;
      var x0 = (W - (inRow * bestW + (inRow - 1) * G)) / 2;
      place(t, x0 + (idx % cols) * (bestW + G) + bestW / 2, y0 + row * (th + G) + th / 2, bestW / 2, th / 2);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Presentation (phase C)
  //
  // One stage slot ("presentation") for whatever is being shared. The host's
  // tray in the green room is a deck: images, PDF pages, video files and live
  // screens, in order. Clicking one puts it on stage; ← / → (or a clicker's
  // PageUp / PageDown) step through the deck.
  //
  //   Files stay in the host's browser (IndexedDB, per conference). PDFs are
  //   turned into page images when added (pdf.js, loaded only then).
  //   The current slide is drawn onto a 1920×1080 canvas and published through
  //   the screen-share pipeline, so every viewer pulls one ordinary video track
  //   (+ one audio track for video sound). Switching slides never renegotiates.
  //   A guest's screen share also lands in this slot; the host puts it on stage.
  // ─────────────────────────────────────────────────────────────────────────────

  var PRES_ID = 'presentation';
  var PRES_W = 1920, PRES_H = 1080;
  var PRES_MAX_PDF_PAGES = 150;
  var PRES_PROXY_URL   = '/newauth/api/dotappsproxy';   // the app's proxy, raw=true mode (images / PDFs as bytes)
  var PDFJS_URL        = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  var PDFJS_WORKER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  var _pres = {
    orch: null, confID: null,
    items: [],          // { id, kind: image|pdf|video|screen, name, thumb, blob | pages[] | stream+video }
    slides: [],         // the deck, flattened: { itemId, page }
    index: -1,          // slide on show (-1 = not presenting)
    busy: '', starting: false, token: 0, linkOpen: false, linkDraft: '', ytHint: false,
    canvas: null, g: null, stream: null, timer: null, drawSrc: null,
    sendTrack: null,    // video track going out now: the canvas, or a live screen sent as-is
    view: null,         // MediaStream of sendTrack, for the host's own presentation tile
    pausedByStage: false, holder: null,
    audioCtx: null, dest: null, media: null, mediaNode: null
  };

  // ── Storage (IndexedDB) ───────────────────────────────────────────────────────

  var _presDbP = null;
  function _presDb() {
    if (_presDbP) return _presDbP;
    _presDbP = new Promise((res, rej) => {
      var r = indexedDB.open('dotconf-presentations', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' }).createIndex('confID', 'confID');
      r.onsuccess = () => res(r.result);
      r.onerror = () => { _presDbP = null; rej(r.error); };
    });
    return _presDbP;
  }

  async function _presIdb(mode, fn) {
    var db = await _presDb();
    return new Promise((res, rej) => {
      var tx = db.transaction('items', mode);
      var req = fn(tx.objectStore('items'));
      tx.oncomplete = () => res(req ? req.result : undefined);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  }

  async function _presLoad(confID) {
    if (_pres.confID === confID) { _presRenderTray(); return; }
    _pres.confID = confID;
    var live = _pres.items.filter(x => x.kind === 'screen');
    try {
      var saved = await _presIdb('readonly', os => os.index('confID').getAll(confID)) || [];
      _pres.items = saved.sort((a, b) => a.order - b.order).concat(live);
    } catch (e) {
      console.warn('[dotconf] presentation tray could not be read:', e);
      _pres.items = live;
    }
    _presRebuild();
    _presRenderTray();
  }

  // The deck: every slide in order. Keeps the current slide when items change.
  function _presRebuild() {
    var cur = _pres.index >= 0 ? _pres.slides[_pres.index] : null;
    _pres.slides = [];
    _pres.items.forEach(it => {
      var n = it.kind === 'pdf' ? it.pages.length : 1;
      for (var p = 0; p < n; p++) _pres.slides.push({ itemId: it.id, page: p });
    });
    if (cur) _pres.index = _pres.slides.findIndex(s => s.itemId === cur.itemId && s.page === cur.page);
  }

  function _presItemOf(slide) { return slide ? _pres.items.find(x => x.id === slide.itemId) : null; }
  function _presFirstSlide(id) { return _pres.slides.findIndex(s => s.itemId === id); }

  // ── Adding things ─────────────────────────────────────────────────────────────

  function _presThumbOf(src) {
    var c = document.createElement('canvas');
    c.width = 192; c.height = 108;
    var g = c.getContext('2d');
    g.fillStyle = '#0b0f1c'; g.fillRect(0, 0, 192, 108);
    var sw = src.videoWidth || src.width, sh = src.videoHeight || src.height;
    if (sw && sh) {
      var k = Math.min(192 / sw, 108 / sh), w = sw * k, h = sh * k;
      try { g.drawImage(src, (192 - w) / 2, (108 - h) / 2, w, h); } catch (_) {}
    }
    return c.toDataURL('image/jpeg', 0.72);
  }

  function _presVideoThumb(blob) {
    return new Promise(res => {
      var v = document.createElement('video'), url = URL.createObjectURL(blob), done = false;
      var finish = t => { if (done) return; done = true; URL.revokeObjectURL(url); v.removeAttribute('src'); res(t); };
      v.muted = true; v.preload = 'auto'; v.playsInline = true;
      v.onloadeddata = () => { v.currentTime = Math.min(1, (v.duration || 2) / 2); };
      v.onseeked = () => finish(_presThumbOf(v));
      v.onerror = () => finish(null);
      setTimeout(() => finish(null), 8000);
      v.src = url;
    });
  }

  var _pdfJsP = null;
  function _presLoadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (_pdfJsP) return _pdfJsP;
    _pdfJsP = new Promise((res, rej) => {
      var sc = document.createElement('script');
      sc.src = PDFJS_URL;
      sc.onload = () => {
        if (!window.pdfjsLib) { _pdfJsP = null; rej(new Error('pdfjs')); return; }
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        res(window.pdfjsLib);
      };
      sc.onerror = () => { _pdfJsP = null; sc.remove(); rej(new Error('pdfjs')); };
      document.head.appendChild(sc);
    });
    return _pdfJsP;
  }

  // Every page becomes a JPEG sized to fit 1920×1080, so presenting never needs pdf.js.
  async function _presPdfPages(file, onPage) {
    var lib = await _presLoadPdfJs();
    var doc = await lib.getDocument({ data: await file.arrayBuffer() }).promise;
    var total = doc.numPages, n = Math.min(total, PRES_MAX_PDF_PAGES), pages = [];
    try {
      for (var i = 1; i <= n; i++) {
        var page = await doc.getPage(i);
        var vp1 = page.getViewport({ scale: 1 });
        var vp = page.getViewport({ scale: Math.min(PRES_W / vp1.width, PRES_H / vp1.height) });
        var c = document.createElement('canvas');
        c.width = Math.round(vp.width); c.height = Math.round(vp.height);
        var g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: g, viewport: vp }).promise;
        pages.push(await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9)));
        page.cleanup();
        if (onPage) onPage(i, n);
      }
    } finally {
      doc.destroy();
    }
    return { pages: pages, total: total };
  }

  async function _presAddFiles(files) {
    var confID = _pres.confID;
    if (!confID) return;
    for (var file of Array.from(files || [])) {
      var kind = /^image\//.test(file.type) ? 'image'
        : (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) ? 'pdf'
        : /^video\//.test(file.type) ? 'video' : null;
      if (!kind) { _showError(file.name + ' — only images, PDFs and videos can go in the tray.'); continue; }
      var label = file.name.replace(/\.[^.]+$/, '');
      _pres.busy = 'Adding ' + label + '…';
      _presRenderTray();
      try {
        var it = { id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
                   confID: confID, kind: kind, name: label, order: Date.now(), thumb: null };
        if (kind === 'image') {
          it.blob = file;
          var bm = await createImageBitmap(file);
          it.thumb = _presThumbOf(bm);
          if (bm.close) bm.close();
        } else if (kind === 'pdf') {
          var r = await _presPdfPages(file, (i, n) => { _pres.busy = 'Reading ' + label + ' — page ' + i + ' of ' + n; _presRenderTray(); });
          if (!r.pages.length) throw new Error('empty');
          it.pages = r.pages;
          var bm2 = await createImageBitmap(r.pages[0]);
          it.thumb = _presThumbOf(bm2);
          if (bm2.close) bm2.close();
          if (r.total > r.pages.length) _showNotice(label + ': only the first ' + r.pages.length + ' of ' + r.total + ' pages were added.');
        } else {
          it.blob = file;
          it.thumb = await _presVideoThumb(file);
        }
        await _presIdb('readwrite', os => os.put(it));
        if (_pres.confID !== confID) continue;   // switched conference meanwhile (it's saved for later)
        _pres.items.push(it);
        _presRebuild();
      } catch (e) {
        console.error('[dotconf] adding to the tray failed:', file.name, e);
        _showError(e && e.name === 'QuotaExceededError' ? 'Not enough browser storage for ' + file.name + '.'
          : e && e.message === 'pdfjs' ? 'Could not load the PDF reader — check your connection and try again.'
          : 'Could not read ' + file.name + '.');
      }
    }
    _pres.busy = '';
    _presRenderTray();
  }

  // A live screen, window or tab as a slide. Must run inside the click (browser rule).
  async function _presAddScreen(orch) {
    _pres.ytHint = false;
    _presEnsureAudio();
    var stream, controller = null;
    try {
      var opts = { video: { frameRate: { ideal: 30, max: 30 } }, audio: true, systemAudio: 'include', selfBrowserSurface: 'exclude' };
      if (window.CaptureController) { controller = new CaptureController(); opts.controller = controller; }
      stream = await navigator.mediaDevices.getDisplayMedia(opts);
      // Must be called right away (within a second of the picker closing).
      if (controller && controller.setFocusBehavior) {
        try { controller.setFocusBehavior('no-focus-change'); } catch (_) {}
      }
    } catch (e) {
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') _showError('Could not capture the screen.');
      return;
    }
    var vt = stream.getVideoTracks()[0], at = stream.getAudioTracks()[0];
    var surface = vt.getSettings ? vt.getSettings().displaySurface : '';
    // Keep the host on this page — Chrome otherwise jumps to the tab being shared,
    // and the presentation controls (and the drawing) would be in a background tab.
    var v = document.createElement('video');
    v.muted = true; v.playsInline = true;
    v.style.cssText = 'width:2px;height:2px;';
    _presHolder().appendChild(v);
    v.srcObject = new MediaStream([vt]);
    v.play().catch(() => {});
    var it = { id: 'screen' + Date.now(), kind: 'screen', stream: stream, video: v, thumb: null,
               name: surface === 'browser' ? 'Shared tab' : surface === 'window' ? 'Shared window' : 'Shared screen' };
    if (at) it.audioNode = _pres.audioCtx.createMediaStreamSource(new MediaStream([at]));
    vt.onended = () => _presRemove(it.id);
    _pres.items.push(it);
    _presRebuild();
    await new Promise(r => { if (v.readyState >= 2) r(); else { v.onloadeddata = r; setTimeout(r, 1500); } });
    it.thumb = _presThumbOf(v);
    await _presPresent(orch || _pres.orch, _presFirstSlide(it.id));
  }

  // A web link to an image or PDF. The app's proxy fetches it (browsers can't read
  // most other sites' files), then it's added like a file and kept in this browser.
  async function _presAddLink(link) {
    var url = String(link || '').trim();
    if (!url) return false;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    // YouTube can't be drawn into the presentation, so open the video in a new tab
    // (still inside the click, so it isn't blocked) and point the host to Screen.
    if (/^https?:\/\/([a-z0-9-]+\.)*(youtube\.com|youtu\.be)\//i.test(url)) {
      var w = window.open(url, '_blank');
      if (!w) {
        _showError('Your browser blocked the new tab. Open the video yourself, then use Screen, pick its tab and tick “Share tab audio”.');
        return false;
      }
      try { w.opener = null; } catch (_) {}
      _pres.ytHint = true;
      _presRenderTray();
      return true;
    }
    var orch = _pres.orch, conf = orch && _getCurrentDotConf(orch);
    if (!conf) return false;
    _pres.busy = 'Fetching the link…';
    _presRenderTray();
    try {
      var res = await fetch(PRES_PROXY_URL + '?raw=true&url=' + encodeURIComponent(url));
      if (!res.ok) {
        var j = {};
        try { j = await res.json(); } catch (_) {}
        var err = new Error(j.error || '');
        err.status = res.status;
        throw err;
      }
      var blob = await res.blob();
      var name = res.headers.get('X-File-Name') || 'Link';
      _pres.busy = '';
      await _presAddFiles([new File([blob], name, { type: blob.type })]);
      return true;
    } catch (e) {
      console.warn('[dotconf] link fetch failed:', e);
      _showError(e.status === 415 ? (e.message === 'web page'
          ? 'That link is a web page, not an image or PDF. To show a web page, use Screen and pick its tab.'
          : 'That link isn’t an image or a PDF.')
        : e.status === 413 ? 'That file is too large (30 MB at most).'
        : e.status === 400 ? 'That link can’t be used — ' + (e.message || 'check it and try again') + '.'
        : e.status === 504 ? 'The site took too long to answer.'
        : 'Could not fetch that link' + (e.message ? ' — ' + e.message : '') + '.');
      _pres.busy = '';
      _presRenderTray();
      return false;
    }
  }

  async function _presRemove(id) {
    var it = _pres.items.find(x => x.id === id);
    if (!it) return;
    var cur = _pres.slides[_pres.index];
    var wasCur = !!cur && cur.itemId === id;
    var at = wasCur ? _presFirstSlide(id) : -1;
    if (wasCur) _pres.index = -1;
    _pres.items = _pres.items.filter(x => x !== it);
    if (it.kind === 'screen') {
      if (it.audioNode) try { it.audioNode.disconnect(); } catch (_) {}
      it.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
      it.video.srcObject = null;
      it.video.remove();
    } else {
      _presIdb('readwrite', os => os.delete(id)).catch(e => console.warn('[dotconf] tray delete failed:', e));
      if (_pres.media && _pres.media._itemId === id) { _pres.media.pause(); _pres.media._itemId = null; }
    }
    _presRebuild();
    if (wasCur) {
      if (_pres.slides.length && _myScreen) await _presGo(Math.min(at, _pres.slides.length - 1));
      else await _presStop(_pres.orch);
    }
    _presRenderTray();
  }

  // ── Drawing: the slide on show → 1920×1080 canvas → published video track ──────

  function _presEnsureAudio() {
    if (!_pres.audioCtx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      _pres.audioCtx = new AC();
    }
    if (_pres.audioCtx.state === 'suspended') _pres.audioCtx.resume().catch(() => {});
    var t = _pres.dest && _pres.dest.stream.getAudioTracks()[0];
    if (!t || t.readyState !== 'live') _pres.dest = _pres.audioCtx.createMediaStreamDestination();
  }

  // Canvas video + mixed audio (video files, screen audio). Recreated after a stop.
  function _presStream() {
    _presEnsureAudio();
    var vt = _pres.stream && _pres.stream.getVideoTracks()[0];
    var at = _pres.stream && _pres.stream.getAudioTracks()[0];
    if (vt && vt.readyState === 'live' && at && at.readyState === 'live') return _pres.stream;
    if (!_pres.canvas) {
      _pres.canvas = document.createElement('canvas');
      _pres.canvas.width = PRES_W; _pres.canvas.height = PRES_H;
      _pres.canvas.style.cssText = 'width:2px;height:2px;';
      _pres.g = _pres.canvas.getContext('2d');
    }
    // The canvas must be in the page: with GPU drawing, a canvas outside the page is
    // never repainted, so its stream sends the first frame and then freezes.
    if (!_pres.canvas.isConnected) _presHolder().appendChild(_pres.canvas);
    var cv;
    _pres.writer = null;
    if (window.MediaStreamTrackGenerator && window.VideoFrame) {
      // Chrome / Edge: we hand every drawn frame to the track ourselves — no reliance on
      // the canvas being repainted, and it keeps going in a background tab.
      var gen = new MediaStreamTrackGenerator({ kind: 'video' });
      _pres.writer = gen.writable.getWriter();
      cv = gen;
    } else {
      // Others: frames whenever the canvas changes (up to 30 fps).
      cv = _pres.canvas.captureStream(30).getVideoTracks()[0];
    }
    _pres.stream = new MediaStream([cv, _pres.dest.stream.getAudioTracks()[0]]);
    return _pres.stream;
  }

  function _presDraw() {
    var g = _pres.g;
    if (!g) return;
    g.fillStyle = '#000';
    g.fillRect(0, 0, PRES_W, PRES_H);
    var src = _pres.drawSrc;
    var sw = src && (src.videoWidth || src.width), sh = src && (src.videoHeight || src.height);
    if (sw && sh) {
      var k = Math.min(PRES_W / sw, PRES_H / sh), w = sw * k, h = sh * k;
      try { g.drawImage(src, (PRES_W - w) / 2, (PRES_H - h) / 2, w, h); } catch (_) {}
    }
    var t = _pres.stream && _pres.stream.getVideoTracks()[0];
    if (_pres.writer && t && t.readyState === 'live') {
      if (_pres.writer.desiredSize !== null && _pres.writer.desiredSize <= 0) return;   // encoder busy — skip this frame
      try {
        var frame = new VideoFrame(_pres.canvas, { timestamp: Math.round(performance.now() * 1000) });
        _pres.writer.write(frame).catch(() => { try { frame.close(); } catch (_) {} });
      } catch (e) {
        if (!_pres.frameErr) { _pres.frameErr = true; console.error('[dotconf] presentation frame failed:', e); }
      }
    } else if (t && t.requestFrame) t.requestFrame();
  }

  // Moving content (video, screens) at 30 fps; still slides once a second so a
  // viewer who joins late still gets a picture quickly.
  function _presLoop(moving) {
    clearInterval(_pres.timer);
    _pres.timer = setInterval(_presDraw, moving ? 33 : 1000);
    _presDraw();
  }

  async function _presTune(moving) {
    var vt = _pres.sendTrack || (_pres.stream && _pres.stream.getVideoTracks()[0]);
    var item = _presItemOf(_pres.slides[_pres.index]);
    if (vt && 'contentHint' in vt) vt.contentHint = item && item.kind === 'screen' ? 'detail' : moving ? 'motion' : 'detail';
    var tx = _myScreen && _myScreen.stream === _pres.stream ? _myScreen.videoTx : null;
    if (!tx) return;
    try {
      var p = tx.sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxFramerate = moving ? 30 : 15;
      p.encodings[0].maxBitrate = moving ? 4000000 : 2500000;
      await tx.sender.setParameters(p);
    } catch (_) { /* best effort */ }
  }

  // Source <video> elements live in the page (a 2 px corner box): browsers may stop
  // decoding the picture of a video that isn't in the page and play only its sound.
  function _presHolder() {
    if (_pres.holder && _pres.holder.isConnected) return _pres.holder;
    var d = document.createElement('div');
    d.id = 'dotconf-pres-src';
    d.setAttribute('aria-hidden', 'true');
    d.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;overflow:hidden;opacity:.01;pointer-events:none;z-index:1;';
    document.body.appendChild(d);
    _pres.holder = d;
    return d;
  }

  function _presVideoEl() {
    if (_pres.media) { if (!_pres.media.isConnected) _presHolder().appendChild(_pres.media); return _pres.media; }
    var v = document.createElement('video');
    v.playsInline = true; v.preload = 'auto';
    v.style.cssText = 'width:2px;height:2px;';
    _presHolder().appendChild(v);
    // Picture missing but sound playing = a format this browser can't decode (often iPhone HEVC .mov)
    v.addEventListener('loadedmetadata', () => {
      if (v.videoWidth) return;
      var it = _pres.items.find(x => x.id === v._itemId);
      _showError((it ? it.name : 'This video') + ': this browser can play its sound but not its picture. ' +
        'Convert it to MP4 (H.264) and add it again.');
    });
    _pres.mediaNode = _pres.audioCtx.createMediaElementSource(v);   // its sound now only goes where we connect it
    v.onplay = v.onpause = v.onended = () => { if (_show) _show.presSig = ''; };
    _pres.media = v;
    return v;
  }

  // Point the outgoing video at `track` without renegotiating, and keep the host's
  // own presentation tile showing the same thing.
  async function _presSendTrack(track) {
    _pres.sendTrack = track;
    var cur = _pres.view && _pres.view.getVideoTracks()[0];
    if (cur !== track) _pres.view = track ? new MediaStream([track]) : null;
    var tx = _myScreen && _myScreen.stream === _pres.stream ? _myScreen.videoTx : null;
    if (tx && tx.sender && tx.sender.track !== track) {
      try { await tx.sender.replaceTrack(track); }
      catch (e) { console.error('[dotconf] switching the presentation video failed:', e); }
    }
  }

  // Show slide `index` (already presenting, or about to).
  async function _presGo(index) {
    var sl = _pres.slides[index], item = _presItemOf(sl);
    if (!item) return;
    var token = ++_pres.token;
    _presStream();
    _pres.index = index;

    // Previous slide's sound off
    if (_pres.mediaNode) try { _pres.mediaNode.disconnect(); } catch (_) {}
    _pres.items.forEach(x => { if (x.audioNode) try { x.audioNode.disconnect(); } catch (_) {} });
    if (_pres.media && !(item.kind === 'video' && _pres.media._itemId === item.id)) _pres.media.pause();

    var src = null, moving = false;
    try {
      if (item.kind === 'image' || item.kind === 'pdf') {
        src = await createImageBitmap(item.kind === 'pdf' ? item.pages[sl.page] : item.blob);
      } else if (item.kind === 'video') {
        var v = _presVideoEl();
        if (v._itemId !== item.id) {
          if (v._url) URL.revokeObjectURL(v._url);
          v._url = URL.createObjectURL(item.blob);
          v.src = v._url;
          v._itemId = item.id;
        }
        _pres.mediaNode.connect(_pres.dest);                 // to the show
        _pres.mediaNode.connect(_pres.audioCtx.destination); // and so the presenter hears it
        src = v; moving = true;
        v.play().catch(e => console.warn('[dotconf] video play failed:', e));
      } else if (item.kind === 'screen') {
        src = null; moving = true;
        if (item.audioNode) item.audioNode.connect(_pres.dest);
      }
    } catch (e) {
      console.error('[dotconf] could not show slide:', e);
      _showError('Could not show ' + item.name + '.');
    }
    if (token !== _pres.token) { if (src && src.close) src.close(); return; }   // a newer click won
    if (_pres.drawSrc && _pres.drawSrc !== src && _pres.drawSrc.close) _pres.drawSrc.close();
    _pres.drawSrc = src;
    _pres.pausedByStage = false;
    if (item.kind === 'screen') {
      clearInterval(_pres.timer); _pres.timer = null;
      await _presSendTrack(item.stream.getVideoTracks()[0]);
    } else {
      _presLoop(moving);
      await _presSendTrack(_pres.stream.getVideoTracks()[0]);
    }
    _presTune(moving);
    _presRenderTray();
  }

  function _presStep(d) {
    var i = _pres.index + d;
    if (_pres.index >= 0 && i >= 0 && i < _pres.slides.length) _presGo(i);
  }

  // Click on a slide: show it, starting the presentation (and putting it on stage) if needed.
  async function _presPresent(orch, index) {
    if (index < 0 || !_pres.slides[index] || !orch) return;
    if (_activeShare && _activeShare.participantDisplayID !== _cachedMyId) {
      _showError(_dotconfNameOf(orch, _activeShare.participantDisplayID) + ' is sharing their screen right now.');
      return;
    }
    _presEnsureAudio();
    if (!_myScreen) {
      if (_pres.starting) return;
      _pres.starting = true;
      _presRenderTray();
      var stream = _presStream();
      await _presGo(index);   // first frame ready before anyone pulls
      var ok = await _startScreenShare(orch, 'full', true, stream);
      _pres.starting = false;
      if (!ok) { _presReset(); _presRenderTray(); return; }
      if (_pres.sendTrack) await _presSendTrack(_pres.sendTrack);
      _presTune(_presItemOf(_pres.slides[_pres.index]) && /video|screen/.test(_presItemOf(_pres.slides[_pres.index]).kind));
    } else {
      await _presGo(index);
    }
    if (!_showStage.includes(PRES_ID)) _dotconfToggleStage(orch, PRES_ID);
    _presRenderTray();
  }

  async function _presStop(orch) {
    _presReset();
    if (_myScreen && orch) await _stopScreenShare(orch);   // the server takes it off stage
    _presRenderTray();
  }

  // Local cleanup. hard: leaving the call — also close the screens being captured.
  function _presReset(hard) {
    clearInterval(_pres.timer);
    _pres.timer = null;
    _pres.token++;
    _pres.index = -1;
    _pres.starting = false;
    if (_pres.media) _pres.media.pause();
    if (_pres.mediaNode) try { _pres.mediaNode.disconnect(); } catch (_) {}
    if (_pres.drawSrc && _pres.drawSrc.close) _pres.drawSrc.close();
    _pres.drawSrc = null;
    _pres.sendTrack = null;
    _pres.view = null;
    _pres.pausedByStage = false;
    // live screens end with the presentation
    _pres.items.filter(x => x.kind === 'screen').forEach(it => {
      if (it.audioNode) try { it.audioNode.disconnect(); } catch (_) {}
      it.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
      it.video.srcObject = null;
      it.video.remove();
    });
    _pres.items = _pres.items.filter(x => x.kind !== 'screen');
    _presRebuild();
    if (hard) {
      if (_pres.stream) _pres.stream.getTracks().forEach(t => t.stop());
      _pres.stream = null;
      _pres.confID = null;
    }
  }

  // Console: await __dotconfPres() — is the presentation actually sending frames?
  window.__dotconfPres = async () => {
    var tx = _myScreen && _myScreen.videoTx;
    var frames = async () => {
      if (!tx || !tx.sender || !tx.sender.getStats) return null;
      var n = null;
      (await tx.sender.getStats()).forEach(r => { if (r.type === 'outbound-rtp') n = (n || 0) + (r.framesEncoded || 0); });
      return n;
    };
    var a = await frames();
    await new Promise(r => setTimeout(r, 2000));
    var b = await frames();
    var it = _presItemOf(_pres.slides[_pres.index]);
    return {
      presenting: !!it, showing: it ? it.kind + ' — ' + it.name : null,
      sending: _pres.sendTrack ? (_pres.sendTrack === (_pres.stream && _pres.stream.getVideoTracks()[0]) ? 'canvas' : 'screen as-is') : null,
      senderTrackMatches: !!(tx && tx.sender && tx.sender.track === _pres.sendTrack),
      framesSentIn2s: a === null || b === null ? 'n/a' : b - a,
      canvasInPage: !!(_pres.canvas && _pres.canvas.isConnected),
      frameMethod: _pres.writer ? 'generator' : 'canvas capture',
      video: _pres.media ? { width: _pres.media.videoWidth, paused: _pres.media.paused, time: +_pres.media.currentTime.toFixed(1) } : null,
      tabVisible: document.visibilityState
    };
  };

  function _presOnKey(e) {
    if (!_show || !_show.isHost || !_myScreen || _pres.index < 0) return;
    var t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (document.getElementById('dotconf-brand-editor')) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); _presStep(1); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); _presStep(-1); }
  }

  // ── Tray (host's green room) ──────────────────────────────────────────────────

  // Hosts and producers on a non-Chromium browser get a nudge: presenting videos,
  // sharing a tab with sound, and recording rely on Chrome / Edge features.
  function _dotconfIsChromium() {
    var b = navigator.userAgentData && navigator.userAgentData.brands;
    if (b && b.some(x => /Chromium/i.test(x.brand))) return true;
    var ua = navigator.userAgent;
    return /Chrome\/|Edg\/|CriOS\//.test(ua) && !/Firefox\/|FxiOS\//.test(ua);
  }
  function _dotconfBrowserName() {
    var ua = navigator.userAgent;
    return /Firefox\/|FxiOS\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'this browser';
  }
  var BROWSER_NUDGE_KEY = 'dotconf-browser-nudge-dismissed';
  function _dotconfBrowserNudgeDismissed() {
    try { return localStorage.getItem(BROWSER_NUDGE_KEY) === '1'; } catch (_) { return false; }
  }

  function _presRenderTray() {
    var sh = _show;
    if (!sh || !sh.presBox) return;
    var box = sh.presBox, orch = sh.orch;
    var other = _activeShare && _activeShare.participantDisplayID !== _cachedMyId ? _activeShare : null;
    var sharing = !!(other || _myScreen);
    var onStage = _showStage.includes(PRES_ID);
    var sl = _pres.index >= 0 ? _pres.slides[_pres.index] : null, cur = _presItemOf(sl);
    var status = other ? _dotconfNameOf(orch, other.participantDisplayID) + ' is sharing their screen'
      : _pres.busy ? _pres.busy
      : _pres.starting ? 'Starting…'
      : cur ? cur.name + (cur.kind === 'pdf' ? ' · page ' + (sl.page + 1) + ' of ' + cur.pages.length : '')
      : _pres.items.length ? 'Click a slide to show it' : 'Add slides, images or videos';

    box.innerHTML = '';
    if (!_dotconfIsChromium() && !_dotconfBrowserNudgeDismissed()) {
      var nudge = document.createElement('div');
      nudge.className = 'dcs-nudge';
      nudge.setAttribute('role', 'note');
      nudge.innerHTML = '<span></span><button type="button" aria-label="Dismiss">×</button>';
      nudge.querySelector('span').textContent = 'You’re using ' + _dotconfBrowserName() +
        '. Presenting videos, sharing a tab with sound, and recording may not work properly here — please use Chrome or Edge.';
      nudge.querySelector('button').onclick = () => {
        try { localStorage.setItem(BROWSER_NUDGE_KEY, '1'); } catch (_) {}
        _presRenderTray();
      };
      box.appendChild(nudge);
    }
    var row = document.createElement('button');
    row.type = 'button';
    row.className = 'dcs-row dcs-prow' + (onStage && sharing ? ' on' : '');
    row.innerHTML = '<div class="dcs-av" aria-hidden="true">▶</div><div style="min-width:0"><div class="dcs-nm">Presentation</div>' +
      '<div class="dcs-st" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div></div><span class="dcs-go"></span>';
    row.querySelector('.dcs-st').textContent = status;
    row.querySelector('.dcs-go').textContent = sharing ? (onStage ? 'On stage' : 'To stage') : '';
    if (sharing) {
      row.setAttribute('aria-pressed', onStage ? 'true' : 'false');
      row.onclick = () => _dotconfToggleStage(orch, PRES_ID);
    } else row.setAttribute('aria-disabled', 'true');
    var prw = document.createElement('div');
    prw.className = 'dcs-rw';
    prw.appendChild(row);
    if (sharing && onStage) {
      prw.classList.add('has-spot');
      prw.appendChild(_dotconfSpotButton(orch, PRES_ID, 'the presentation'));
      if (_showSpot === PRES_ID) row.querySelector('.dcs-go').textContent = 'Spotlight';
    }
    box.appendChild(prw);

    var grid = document.createElement('div');
    grid.className = 'dcs-thumbs';
    _pres.items.forEach(it => {
      var b = document.createElement('button');
      b.type = 'button';
      // The slide that's showing on stage: clicking it again takes it off, like a person's row.
      var live = !!(cur && cur.id === it.id && _myScreen && _showStage.includes(PRES_ID));
      b.className = 'dcs-th' + (cur && cur.id === it.id ? ' cur' : '');
      b.title = it.name + (live ? ' — on stage. Click to take it off' : ' — click to show') + (it.kind === 'screen' ? '' : '. Delete key removes it.');
      b.setAttribute('aria-label', (live ? 'Take ' + it.name + ' off stage' : 'Show ' + it.name));
      if (live) b.setAttribute('aria-pressed', 'true');
      if (it.thumb) b.style.backgroundImage = 'url(' + it.thumb + ')';
      else b.textContent = it.name;
      var badge = it.kind === 'pdf' ? it.pages.length + 'p' : it.kind === 'video' ? '▶ video' : it.kind === 'screen' ? '● live' : '';
      if (badge) { var i = document.createElement('i'); i.textContent = badge; b.appendChild(i); }
      var x = document.createElement('span');
      x.className = 'x'; x.textContent = '×'; x.title = it.kind === 'screen' ? 'Stop sharing this' : 'Remove from the tray';
      x.onclick = e => { e.stopPropagation(); _presRemove(it.id); };
      b.appendChild(x);
      b.onclick = async () => {
        if (live) { await _dotconfToggleStage(orch, PRES_ID); _presRenderTray(); return; }
        _presPresent(orch, _presFirstSlide(it.id));
      };
      b.onkeydown = e => { if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); _presRemove(it.id); } };
      grid.appendChild(b);
    });
    var add = document.createElement('label');
    add.className = 'dcs-th add';
    add.title = 'Add images, PDFs or videos — they stay in this browser';
    add.innerHTML = '<b>+</b><span>Add files</span><input type="file" multiple accept="image/*,application/pdf,.pdf,video/*" style="position:absolute;width:1px;height:1px;opacity:0;">';
    var input = add.querySelector('input');
    input.onchange = () => { var f = Array.from(input.files || []); input.value = ''; _presAddFiles(f); };
    grid.appendChild(add);
    if (_dotconfCanShareScreen()) {
      var scr = document.createElement('button');
      scr.type = 'button';
      scr.className = 'dcs-th add' + (_pres.ytHint ? ' hint' : '');
      scr.title = 'Show a screen, window or browser tab';
      scr.innerHTML = '<b>▣</b><span>Screen</span>';
      scr.onclick = () => _presAddScreen(orch);
      grid.appendChild(scr);
    }
    var lnk = document.createElement('button');
    lnk.type = 'button';
    lnk.className = 'dcs-th add';
    lnk.title = 'Add an image or PDF from a web link';
    lnk.setAttribute('aria-expanded', _pres.linkOpen ? 'true' : 'false');
    lnk.innerHTML = '<b>↗</b><span>Link</span>';
    lnk.onclick = () => { _pres.linkOpen = !_pres.linkOpen; _presRenderTray(); };
    grid.appendChild(lnk);
    box.appendChild(grid);

    if (_pres.ytHint) {
      var yh = document.createElement('div');
      yh.className = 'dcs-yth';
      yh.setAttribute('role', 'status');
      yh.innerHTML = '<span>The video opened in a new tab. Now click <b>Screen</b>, pick that tab, and tick <b>Share tab audio</b>.</span>' +
        '<button type="button" aria-label="Dismiss">×</button>';
      yh.querySelector('button').onclick = () => { _pres.ytHint = false; _presRenderTray(); };
      box.appendChild(yh);
    }

    if (_pres.linkOpen) {
      var form = document.createElement('form');
      form.className = 'dcs-plink';
      form.noValidate = true;   // "example.com/file.pdf" without https:// is fine — we add it
      form.innerHTML = '<input type="url" inputmode="url" placeholder="Link to an image or PDF" aria-label="Link to an image or PDF">' +
        '<button type="submit" class="go">Add</button><button type="button" class="no" aria-label="Cancel">×</button>';
      var li = form.querySelector('input');
      li.value = _pres.linkDraft;
      li.oninput = () => { _pres.linkDraft = li.value; };
      li.onkeydown = e => { if (e.key === 'Escape') { _pres.linkOpen = false; _presRenderTray(); } };
      form.querySelector('.no').onclick = () => { _pres.linkOpen = false; _presRenderTray(); };
      form.onsubmit = async e => {
        e.preventDefault();
        var v = li.value;
        if (!v.trim()) return;
        _pres.linkOpen = false; _pres.linkDraft = '';
        if (!(await _presAddLink(v))) { _pres.linkOpen = true; _pres.linkDraft = v; _presRenderTray(); }
      };
      box.appendChild(form);
      setTimeout(() => { if (li.isConnected && document.activeElement !== li) li.focus(); }, 0);
    }

    if (_myScreen && _pres.index >= 0) {
      var ctl = document.createElement('div');
      ctl.className = 'dcs-pctl';
      var mk = (txt, label, fn, dis) => {
        var c = document.createElement('button');
        c.type = 'button'; c.textContent = txt; c.setAttribute('aria-label', label); c.title = label;
        if (dis) c.setAttribute('disabled', ''); else c.onclick = fn;
        ctl.appendChild(c);
        return c;
      };
      mk('‹', 'Previous slide (←)', () => _presStep(-1), _pres.index <= 0);
      var n = document.createElement('span');
      n.textContent = (_pres.index + 1) + ' / ' + _pres.slides.length;
      ctl.appendChild(n);
      mk('›', 'Next slide (→)', () => _presStep(1), _pres.index >= _pres.slides.length - 1);
      if (cur && cur.kind === 'video' && _pres.media) {
        var paused = _pres.media.paused;
        mk(paused ? '▶' : '❚❚', paused ? 'Play' : 'Pause', () => {
          if (_pres.media.paused) { if (_pres.media.ended) _pres.media.currentTime = 0; _pres.media.play().catch(() => {}); } else _pres.media.pause();
        });
        mk('↺', 'From the start', () => { _pres.media.currentTime = 0; _pres.media.play().catch(() => {}); });
      }
      var stop = mk('Stop', 'Stop presenting', () => _presStop(orch));
      stop.className = 'stop';
      box.appendChild(ctl);
    } else if (!_pres.items.length) {
      var hint = document.createElement('div');
      hint.className = 'dcs-phint';
      hint.textContent = 'Files stay in this browser. ← / → or a clicker change slides.';
      box.appendChild(hint);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Recording (phase D)
  //
  // The host's browser records the stage frame itself (Element Capture: the tab
  // is captured, then cropped to .dcs-frame and its contents only — anything
  // outside or on top of it, like the green room, hover controls, REC pill or
  // self view, is never in the video). What's recorded is what's on screen, so
  // the size is the frame's on-screen size × device pixel ratio.
  //
  // Sound is our own mix of the stage only: voices of people on stage, the
  // host's mic when they're on stage, and the presentation's sound. The green
  // room is never in it.
  //
  // Saved in pieces to IndexedDB as it goes (a long show never fills memory; a
  // crash leaves a recoverable file). Stop → downloads MP4 (or WebM).
  // Chapters (people joining, presentation changes) are logged for YouTube.
  //
  // The server only keeps { active, startedAt, by } so every screen shows the
  // countdown and REC, late joiners see it, and phase E's producer rules know.
  // ─────────────────────────────────────────────────────────────────────────────

  var REC_COUNTDOWN_MS = 3000;
  var REC_SLICE_MS = 2000;
  var REC_VIDEO_BPS = 6000000;
  var REC_TYPES = [
    // H.264 MP4 first (works in every editor and on YouTube); otherwise WebM — a plain
    // "video/mp4" could hold VP9, which many editors can't open.
    'video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=avc1,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'
  ];

  var _recServer = { active: false };   // what the server says (everyone)
  var _rec = {                          // this browser's recorder (host)
    state: 'idle',                      // idle | arming | countdown | recording | stopping
    video: null, recorder: null, mime: '', meta: null, seq: 0, bytes: 0,
    writeQ: Promise.resolve(), startPerf: 0, countTimer: null, clockTimer: null,
    mix: null, events: [], prevStage: null, prevPres: '', list: [], listConf: null, sig: ''
  };
  var _recLiveFlashUntil = 0;

  function _recSupported() {
    return !!(window.RestrictionTarget && window.MediaRecorder && navigator.mediaDevices &&
              navigator.mediaDevices.getDisplayMedia &&
              window.BrowserCaptureMediaStreamTrack && BrowserCaptureMediaStreamTrack.prototype.restrictTo);
  }

  // ── Server state (all screens) ────────────────────────────────────────────────

  function _recOnServer(orchestrator, st) {
    var was = _recServer.active;
    _recServer = st && st.active ? { active: true, startedAt: st.startedAt || Date.now(), by: st.by } : { active: false };
    if (_recServer.active && !was) _recLiveFlashUntil = _recServer.startedAt + 2500;
    if (_recServer.active !== was) _dotconfApplyAudioRouting();   // producer rules change with recording
    // Someone ended it elsewhere (or the call ended) while this browser records → save.
    if (!_recServer.active && was && (_rec.state === 'recording' || _rec.state === 'countdown')) _recStop(orchestrator, 'server');
    if (_show) { _rec.sig = ''; _showWake(); }
  }

  // ── Storage ───────────────────────────────────────────────────────────────────

  var _recDbP = null;
  function _recDb() {
    if (_recDbP) return _recDbP;
    _recDbP = new Promise((res, rej) => {
      var r = indexedDB.open('dotconf-recordings', 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('recs', { keyPath: 'id' }).createIndex('confID', 'confID');
        r.result.createObjectStore('chunks', { keyPath: ['recId', 'seq'] });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => { _recDbP = null; rej(r.error); };
    });
    return _recDbP;
  }

  async function _recIdb(stores, mode, fn) {
    var db = await _recDb();
    return new Promise((res, rej) => {
      var tx = db.transaction(stores, mode);
      var req = fn(tx);
      tx.oncomplete = () => res(req && 'result' in req ? req.result : undefined);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  }

  async function _recLoadList(confID, force) {
    if (!force && _rec.listConf === confID) return;
    _rec.listConf = confID;
    try {
      var all = await _recIdb(['recs'], 'readonly', tx => tx.objectStore('recs').index('confID').getAll(confID)) || [];
      _rec.list = all.sort((a, b) => b.startedAt - a.startedAt);
    } catch (e) {
      console.warn('[dotconf] recordings list could not be read:', e);
      _rec.list = [];
    }
    _rec.sig = '';
    _recRender();
  }

  async function _recFile(meta) {
    var chunks = await _recIdb(['chunks'], 'readonly', tx =>
      tx.objectStore('chunks').getAll(IDBKeyRange.bound([meta.id, 0], [meta.id, Number.MAX_SAFE_INTEGER])));
    return new Blob((chunks || []).map(c => c.blob), { type: meta.mime.split(';')[0] });
  }

  async function _recDownload(meta) {
    try {
      var blob = await _recFile(meta);
      if (!blob.size) { _showError('That recording is empty.'); return; }
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = meta.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 120000);
    } catch (e) {
      console.error('[dotconf] recording download failed:', e);
      _showError('Could not put the recording together — please try again.');
    }
  }

  async function _recDelete(meta) {
    try {
      await _recIdb(['recs', 'chunks'], 'readwrite', tx => {
        tx.objectStore('chunks').delete(IDBKeyRange.bound([meta.id, 0], [meta.id, Number.MAX_SAFE_INTEGER]));
        return tx.objectStore('recs').delete(meta.id);
      });
    } catch (e) { console.warn('[dotconf] delete recording failed:', e); }
    _recLoadList(_rec.listConf, true);
  }

  // ── Sound: the stage only ─────────────────────────────────────────────────────

  // trackId → { track, voice } — voices get the noise clean-up, the presentation doesn't.
  function _recStageAudioTracks() {
    var want = new Map();
    var add = (t, voice) => { if (t && t.readyState === 'live') want.set(t.id, { track: t, voice: voice }); };
    if (_showStage.includes(_cachedMyId) && _localStream) add(_localStream.getAudioTracks()[0], true);   // muted mic = silence
    _showStage.forEach(pid => {
      if (pid === _cachedMyId || pid === PRES_ID) return;
      var el = _audioEls.get(pid);
      add(el && el.srcObject && el.srcObject.getAudioTracks()[0], true);
    });
    if (_showStage.includes(PRES_ID)) {
      if (_myScreen) add(_myScreen.stream.getAudioTracks()[0], false);
      else if (_screenRecv && _activeShare) add(_screenRecv.stream.getAudioTracks()[0], false);
    }
    return want;
  }

  // ── Noise clean-up for voices in the recording ────────────────────────────────
  // source → low-cut (90 Hz: fan rumble, desk thumps) → 40 ms delay → gate → mix.
  // The gate listens to the undelayed signal, so it opens before the first word
  // reaches the output. Each voice's background level is the quietest moment of the
  // last 3 s (a steady fan is learned within 3 s; pauses between words keep it
  // honest). The voice is turned down 20 dB whenever it's less than 9 dB above that
  // — fans, hum and room noise between words disappear.
  var REC_GATE = { lookahead: 0.04, aboveFloorDb: 9, minDb: -62, holdMs: 350, closedGain: 0.1,
                   attack: 0.004, release: 0.09, floorTicks: 150 /* × 20 ms = 3 s */ };
  var _recGateOn = true;   // console: __dotconfRecGate(false) to compare

  function _recVoiceChain(ctx, dest, track) {
    var src = ctx.createMediaStreamSource(new MediaStream([track]));
    var hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 90; hp.Q.value = 0.707;
    var delay = ctx.createDelay(0.2);
    delay.delayTime.value = REC_GATE.lookahead;
    var gate = ctx.createGain();
    gate.gain.value = _recGateOn ? REC_GATE.closedGain : 1;
    var an = ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(hp); hp.connect(delay); delay.connect(gate); gate.connect(dest);
    hp.connect(an);
    return { nodes: [src, hp, delay, gate, an], gate: gate, an: an, buf: new Float32Array(an.fftSize),
             hist: new Float32Array(REC_GATE.floorTicks).fill(0), hi: 0, ticks: 0, open: false, lastLoud: 0 };
  }

  function _recGateTick() {
    var m = _rec.mix;
    if (!m) return;
    var now = performance.now(), t = m.ctx.currentTime;
    m.voices.forEach(v => {
      v.an.getFloatTimeDomainData(v.buf);
      var sum = 0;
      for (var i = 0; i < v.buf.length; i++) sum += v.buf[i] * v.buf[i];
      var db = 10 * Math.log10(sum / v.buf.length + 1e-12);
      // background = quietest moment of the last 3 s of actual sound (digital silence —
      // before audio flows, or a muted mic — says nothing about the room, so skip it)
      if (db > REC_GATE.minDb) { v.hist[v.hi] = db; v.hi = (v.hi + 1) % v.hist.length; v.ticks++; }
      var floor = Infinity;
      for (var k = 0; k < v.hist.length; k++) if (v.hist[k] < floor) floor = v.hist[k];
      // Until 0.5 s has been heard there's no background yet — stay open.
      if (v.ticks < 25 || (db > REC_GATE.minDb && db > floor + REC_GATE.aboveFloorDb)) v.lastLoud = now;
      // Fail open if timers are being slowed (hidden tab): never chop speech.
      var open = !_recGateOn || document.hidden || (now - v.lastLoud) < REC_GATE.holdMs;
      if (open !== v.open) {
        v.open = open;
        v.gate.gain.cancelScheduledValues(t);
        v.gate.gain.setTargetAtTime(open ? 1 : REC_GATE.closedGain, t, open ? REC_GATE.attack : REC_GATE.release);
      }
    });
  }

  window.__dotconfRecGate = on => {
    _recGateOn = on !== false;
    if (_rec.mix) _rec.mix.voices.forEach(v => { v.open = !v.open; });   // re-applied on the next tick
    return 'Recording noise gate ' + (_recGateOn ? 'on' : 'off');
  };

  function _recSyncMix() {
    var m = _rec.mix;
    if (!m) return;
    var want = _recStageAudioTracks();
    m.nodes.forEach((entry, id) => {
      if (want.has(id)) return;
      entry.nodes.forEach(n => { try { n.disconnect(); } catch (_) {} });
      m.voices.delete(id);
      m.nodes.delete(id);
    });
    want.forEach((w, id) => {
      if (m.nodes.has(id)) return;
      try {
        if (w.voice) {
          var chain = _recVoiceChain(m.ctx, m.dest, w.track);
          m.nodes.set(id, chain);
          m.voices.set(id, chain);
        } else {
          var node = m.ctx.createMediaStreamSource(new MediaStream([w.track]));
          node.connect(m.dest);
          m.nodes.set(id, { nodes: [node] });
        }
      } catch (e) { console.warn('[dotconf] could not add a voice to the recording:', e); }
    });
  }

  // ── Start / stop (host) ───────────────────────────────────────────────────────

  async function _recStart(orchestrator) {
    if (_rec.state !== 'idle' || !_show || !_show.frame) return;
    if (!_recSupported()) { _showError('Recording needs Chrome or Edge, version 132 or newer.'); return; }
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf || !_mySessionId) { _showError('Join the call before recording.'); return; }
    if (_recServer.active) { _showError('This show is already being recorded.'); return; }

    _rec.state = 'arming';
    _recRender();
    // The sound mix's engine is made here, inside the click: one made later (after the
    // countdown) can be held paused by the browser, and a silent-paused audio track
    // stops the MP4 writer from writing anything.
    var AC = window.AudioContext || window.webkitAudioContext;
    var mixCtx = new AC();
    mixCtx.resume().catch(() => {});
    var dropMix = () => { mixCtx.close().catch(() => {}); };
    var stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 } }, audio: false,
        preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude'
      });
    } catch (e) {
      dropMix();
      _rec.state = 'idle'; _recRender();
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') _showError('Could not start recording: ' + e.message);
      return;
    }
    var vt = stream.getVideoTracks()[0];
    try {
      var target = await RestrictionTarget.fromElement(_show.frame);
      await vt.restrictTo(target);   // only the stage frame from here on
    } catch (e) {
      vt.stop(); dropMix();
      _rec.state = 'idle'; _recRender();
      console.error('[dotconf] restrictTo failed:', e);
      _showError('Could not record the stage. When the browser asks, choose “This tab”. (' + (e.message || e.name) + ')');
      return;
    }
    if ('contentHint' in vt) vt.contentHint = 'motion';
    _rec.video = vt;

    var st;
    try {
      st = await _cfApi('POST /' + conf.displayID + '/recording?tenantId=' + _getTenantId(orchestrator), { sessionId: _mySessionId, active: true });
    } catch (e) {
      vt.stop(); dropMix(); _rec.video = null; _rec.state = 'idle'; _recRender();
      _showError(/\b409\b/.test(String(e && e.message)) ? 'Someone else is already recording this show.' : 'Could not start recording — please try again.');
      return;
    }
    _rec.mixCtx = mixCtx;
    _rec.state = 'countdown';
    _recOnServer(orchestrator, st);
    vt.onended = () => _recStop(orchestrator, 'ended');   // the browser's own "Stop sharing"
    _rec.countTimer = setTimeout(() => _recBegin(orchestrator, conf), REC_COUNTDOWN_MS);   // local clock: no skew
    _recRender();
  }

  async function _recBegin(orchestrator, conf) {
    _rec.countTimer = null;
    if (_rec.state !== 'countdown' || !_rec.video) return;
    var ctx = _rec.mixCtx;
    _rec.mixCtx = null;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    _rec.mix = { ctx: ctx, dest: ctx.createMediaStreamDestination(), nodes: new Map(), voices: new Map(),
                 gateTimer: setInterval(_recGateTick, 20) };
    // Always some sound, even with nobody on stage: an empty mix sends no audio at all,
    // and the MP4 writer then waits for it and writes nothing.
    try {
      var hush = ctx.createConstantSource();
      hush.offset.value = 0;
      hush.connect(_rec.mix.dest);
      hush.start();
    } catch (_) {}
    _recSyncMix();

    var mime = REC_TYPES.find(t => MediaRecorder.isTypeSupported(t)) || '';
    var rec;
    try {
      rec = new MediaRecorder(new MediaStream([_rec.video, _rec.mix.dest.stream.getAudioTracks()[0]]),
        { mimeType: mime || undefined, videoBitsPerSecond: REC_VIDEO_BPS, audioBitsPerSecond: 160000,
          // A keyframe every 2 s: MP4 is written in pieces that each start at one, so
          // without this the browser holds the video back and a crash could lose it.
          videoKeyFrameIntervalDuration: REC_SLICE_MS });
    } catch (e) {
      console.error('[dotconf] MediaRecorder failed:', e);
      _showError('This browser could not start the recorder.');
      return _recStop(orchestrator, 'error');
    }
    var kit = _brandEffective(conf);
    var when = new Date();
    var pad = n => String(n).padStart(2, '0');
    var title = (kit.showName || conf.name || 'Show').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60);
    var ext = /mp4/.test(rec.mimeType || mime) ? 'mp4' : 'webm';
    _rec.mime = rec.mimeType || mime || 'video/webm';
    _rec.meta = {
      id: 'r' + Date.now().toString(36), confID: conf.displayID, mime: _rec.mime,
      title: title, startedAt: Date.now(), endedAt: null, bytes: 0, done: false, chapters: '',
      fileName: title + ' ' + when.getFullYear() + '-' + pad(when.getMonth() + 1) + '-' + pad(when.getDate()) +
                ' ' + pad(when.getHours()) + pad(when.getMinutes()) + '.' + ext,
      width: _rec.video.getSettings().width || 0, height: _rec.video.getSettings().height || 0
    };
    _rec.seq = 0; _rec.bytes = 0; _rec.writeQ = Promise.resolve();
    _rec.events = []; _rec.prevStage = null; _rec.prevPres = '';
    try { await _recIdb(['recs'], 'readwrite', tx => tx.objectStore('recs').put(_rec.meta)); }
    catch (e) { console.warn('[dotconf] could not save recording info:', e); }

    rec.ondataavailable = ev => {
      if (!ev.data || !ev.data.size || !_rec.meta) return;
      var meta = _rec.meta, seq = _rec.seq++;
      _rec.bytes += ev.data.size;
      meta.bytes = _rec.bytes;
      _rec.writeQ = _rec.writeQ.then(() => _recIdb(['chunks', 'recs'], 'readwrite', tx => {
        tx.objectStore('recs').put(meta);
        return tx.objectStore('chunks').put({ recId: meta.id, seq: seq, blob: ev.data });
      })).catch(e => {
        console.error('[dotconf] saving a piece of the recording failed:', e);
        if (_rec.state === 'recording') {
          _showError(e && e.name === 'QuotaExceededError' ? 'Your browser is out of storage — the recording was stopped and saved up to here.'
                                                          : 'Saving the recording failed — it was stopped and saved up to here.');
          _recStop(orchestrator, 'error');
        }
      });
    };
    rec.onerror = e => { console.error('[dotconf] recorder error:', e); _recStop(orchestrator, 'error'); };
    _rec.recorder = rec;
    rec.start(REC_SLICE_MS);
    _rec.startPerf = performance.now();
    _rec.state = 'recording';
    _rec.clockTimer = setInterval(_recPaintClock, 500);
    _recRender();
  }

  async function _recCancelCountdown(orchestrator) {
    if (_rec.state !== 'countdown') return;
    clearTimeout(_rec.countTimer); _rec.countTimer = null;
    if (_rec.video) { _rec.video.onended = null; _rec.video.stop(); _rec.video = null; }
    if (_rec.mixCtx) { _rec.mixCtx.close().catch(() => {}); _rec.mixCtx = null; }
    _rec.state = 'idle';
    _recRender();
    var conf = _getCurrentDotConf(orchestrator);
    if (conf) _cfApi('POST /' + conf.displayID + '/recording?tenantId=' + _getTenantId(orchestrator), { active: false }).catch(() => {});
  }

  // reason: 'user' | 'ended' (browser bar) | 'server' (stopped elsewhere / call ended) | 'leave' | 'error'
  async function _recStop(orchestrator, reason) {
    if (_rec.state === 'countdown') return _recCancelCountdown(orchestrator);
    if (_rec.state !== 'recording') return;
    _rec.state = 'stopping';
    _recRender();
    clearInterval(_rec.clockTimer); _rec.clockTimer = null;
    var rec = _rec.recorder;
    if (rec && rec.state !== 'inactive') {
      await new Promise(res => { rec.addEventListener('stop', res, { once: true }); try { rec.stop(); } catch (_) { res(); } });
    }
    await _rec.writeQ.catch(() => {});
    if (_rec.video) { _rec.video.onended = null; _rec.video.stop(); }
    if (_rec.mix) {
      clearInterval(_rec.mix.gateTimer);
      _rec.mix.nodes.forEach(e => e.nodes.forEach(n => { try { n.disconnect(); } catch (_) {} }));
      _rec.mix.ctx.close().catch(() => {});
    }

    var meta = _rec.meta;
    var durMs = performance.now() - _rec.startPerf;
    if (meta) {
      meta.endedAt = Date.now();
      meta.durationMs = Math.round(durMs);
      meta.done = true;
      meta.chapters = _recChapters(_rec.events, durMs);
      try { await _recIdb(['recs'], 'readwrite', tx => tx.objectStore('recs').put(meta)); } catch (_) {}
    }
    _rec.video = null; _rec.mix = null; _rec.recorder = null; _rec.meta = null;
    _rec.state = 'idle';

    var conf = orchestrator && _getCurrentDotConf(orchestrator);
    if (reason !== 'server' && conf) {
      _cfApi('POST /' + conf.displayID + '/recording?tenantId=' + _getTenantId(orchestrator), { active: false })
        .catch(e => console.warn('[dotconf] recording stop not reported:', e));
    }
    if (meta) {
      await _recLoadList(meta.confID, true);
      if (reason !== 'leave') _recDownload(meta);
      if (orchestrator && typeof orchestrator.showNotification === 'function') {
        orchestrator.showNotification(reason === 'leave' ? 'Recording saved in this browser — download it from the green room next time.' : 'Recording saved — downloading now.');
      }
    }
    _recRender();
  }

  // ── Chapters ──────────────────────────────────────────────────────────────────

  function _recLogEvent(label) {
    if (_rec.state !== 'recording' || !label) return;
    _rec.events.push({ t: performance.now() - _rec.startPerf, label: label });
  }

  // YouTube: first chapter at 0:00, at least 3, each at least 10 s long.
  function _recChapters(events, durMs) {
    var fmt = ms => {
      var s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60;
      var p = n => String(n).padStart(2, '0');
      return h ? h + ':' + p(m) + ':' + p(ss) : p(m) + ':' + p(ss);
    };
    var out = [{ t: 0, label: 'Intro' }];
    events.forEach(e => {
      var last = out[out.length - 1];
      if (e.t < 10000 && out.length === 1) { last.label = last.label === 'Intro' ? e.label : last.label + ' · ' + e.label; return; }
      if (e.t - last.t < 10000) { last.label += ' · ' + e.label; return; }
      out.push({ t: e.t, label: e.label });
    });
    while (out.length > 1 && durMs - out[out.length - 1].t < 10000) {
      var gone = out.pop();
      out[out.length - 1].label += ' · ' + gone.label;
    }
    return out.map(c => fmt(c.t) + ' ' + c.label.slice(0, 90)).join('\n');
  }

  // Called every show tick while recording: who came on, what's being presented.
  function _recWatch(onStage, byId, presOn) {
    if (_rec.state !== 'recording') return;
    var cur = new Set(onStage);
    if (_rec.prevStage) {
      cur.forEach(pid => {
        if (!_rec.prevStage.has(pid)) _recLogEvent(((byId[pid] && byId[pid].name) || 'A guest') + ' joins');
      });
    }
    _rec.prevStage = cur;
    var key = '', label = '';
    if (presOn) {
      if (_myScreen && _pres.index >= 0) {
        var it = _presItemOf(_pres.slides[_pres.index]);
        key = it ? it.id : 'pres'; label = it ? it.name : 'Presentation';
      } else if (_activeShare) {
        key = 'share:' + _activeShare.participantDisplayID;
        label = _dotconfNameOf(_showOrch, _activeShare.participantDisplayID) + '’s screen';
      }
    }
    if (key && key !== _rec.prevPres) _recLogEvent(label);
    _rec.prevPres = key;
  }

  // ── UI ────────────────────────────────────────────────────────────────────────

  function _recFmtClock(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var p = n => String(n).padStart(2, '0');
    return (s >= 3600 ? Math.floor(s / 3600) + ':' : '') + p(Math.floor(s % 3600 / 60)) + ':' + p(s % 60);
  }
  function _recFmtSize(b) { return !b ? 'empty' : b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b < 1e6 ? Math.max(1, Math.round(b / 1e3)) + ' KB' : Math.round(b / 1e6) + ' MB'; }

  function _recPaintClock() {
    var el = _show && _show.recBox && _show.recBox.querySelector('.dcs-rclock');
    if (el && _rec.state === 'recording') el.textContent = _recFmtClock(performance.now() - _rec.startPerf) + (_rec.bytes ? ' · ' + _recFmtSize(_rec.bytes) : '');
    var mini = _show && _show.root && _show.root.querySelector('.dcs-crec .t');
    if (mini && _rec.state === 'recording') mini.textContent = _recFmtClock(performance.now() - _rec.startPerf);
  }

  // Phones: Record / Stop sits on the folded "Show controls" row, so it's always in reach.
  function _recRenderMini(sh) {
    var box = sh && sh.root && sh.root.querySelector('.dcs-crec');
    if (!box) return;
    var orch = sh.orch;
    box.innerHTML = '';
    if (_rec.state === 'recording' || _rec.state === 'stopping') {
      var stop = document.createElement('button');
      stop.type = 'button'; stop.className = 'stop';
      stop.innerHTML = '<span class="t"></span><span></span>';
      stop.lastChild.textContent = _rec.state === 'stopping' ? 'Saving…' : 'Stop';
      stop.setAttribute('aria-label', _rec.state === 'stopping' ? 'Saving the recording' : 'Stop recording');
      if (_rec.state === 'stopping') stop.disabled = true; else stop.onclick = () => _recStop(orch, 'user');
      box.appendChild(stop);
    } else if (_rec.state === 'countdown' || _rec.state === 'arming') {
      var w = document.createElement('span');
      w.className = 'live'; w.textContent = _rec.state === 'arming' ? 'Choose this tab…' : 'Starting…';
      box.appendChild(w);
    } else if (_recServer.active) {
      var l = document.createElement('span');
      l.className = 'live'; l.innerHTML = '<i></i>REC';
      l.title = 'Someone else is recording';
      box.appendChild(l);
    } else if (_recSupported() || !_dotconfIsPhoneDevice()) {   // phones can't record: no button, just the REC status above
      var go = document.createElement('button');
      go.type = 'button'; go.className = 'go' + (_recSupported() ? '' : ' off');
      go.innerHTML = '<i></i>Record';
      if (_recSupported()) go.onclick = () => _recStart(orch);   // in the click: the browser needs it for the tab picker
      else {
        // Phone browsers can't capture the stage yet — say so instead of hiding the button.
        go.setAttribute('aria-label', 'Record — needs Chrome or Edge on a computer');
        go.onclick = () => { if (typeof orch.showNotification === 'function') orch.showNotification('Recording needs Chrome or Edge on a computer — phone browsers can’t capture the stage yet.'); };
      }
      box.appendChild(go);
    }
  }

  // The size the recording will have: the frame on screen × pixel ratio.
  function _recSizeHint() {
    if (!_show || !_show.frame) return '';
    var r = _show.frame.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    return Math.round(r.width * d) + '×' + Math.round(r.height * d);
  }

  function _recRender() {
    var sh = _show;
    if (!sh || !sh.recBox) return;
    _recRenderMini(sh);
    var box = sh.recBox, orch = sh.orch;
    box.innerHTML = '';
    var top = document.createElement('div');
    top.className = 'dcs-rtop';
    if (_rec.state === 'recording' || _rec.state === 'stopping') {
      top.innerHTML = '<span class="dcs-rdot"></span><b>REC</b><span class="dcs-rclock"></span>';
      var stop = document.createElement('button');
      stop.type = 'button'; stop.className = 'dcs-rbtn stop';
      stop.textContent = _rec.state === 'stopping' ? 'Saving…' : 'Stop';
      if (_rec.state === 'stopping') stop.setAttribute('disabled', '');
      else stop.onclick = () => _recStop(orch, 'user');
      top.appendChild(stop);
      box.appendChild(top);
      _recPaintClock();
    } else if (_rec.state === 'countdown' || _rec.state === 'arming') {
      top.innerHTML = '<span class="dcs-rdot idle"></span><b></b>';
      top.querySelector('b').textContent = _rec.state === 'arming' ? 'Choose “This tab”…' : 'Starting…';
      if (_rec.state === 'countdown') {
        var cancel = document.createElement('button');
        cancel.type = 'button'; cancel.className = 'dcs-rbtn'; cancel.textContent = 'Cancel';
        cancel.onclick = () => _recCancelCountdown(orch);
        top.appendChild(cancel);
      }
      box.appendChild(top);
    } else if (!_recSupported() && _dotconfIsPhoneDevice()) {
      if (_recServer.active) {
        top.innerHTML = '<span class="dcs-rdot"></span><b>REC</b><span class="dcs-rhint">Being recorded</span>';
        box.appendChild(top);
      }
    } else {
      var other = _recServer.active;
      var go = document.createElement('button');
      go.type = 'button'; go.className = 'dcs-rbtn go';
      go.innerHTML = '<span class="dcs-rdot"></span>Record';
      if (other) go.setAttribute('disabled', ''); else go.onclick = () => _recStart(orch);
      top.appendChild(go);
      var hint = document.createElement('span');
      hint.className = 'dcs-rhint';
      hint.textContent = other ? 'Being recorded' : !_recSupported() ? 'Needs Chrome or Edge' : 'Stage at ' + _recSizeHint();
      hint.title = 'The recording is as sharp as the stage on your screen — a bigger window gives a sharper video.';
      top.appendChild(hint);
      box.appendChild(top);
    }
    // Past recordings of this show (kept in this browser)
    _rec.list.filter(m => !_rec.meta || m.id !== _rec.meta.id).slice(0, 4).forEach(m => {
      var row = document.createElement('div');
      row.className = 'dcs-rrow';
      var d = new Date(m.startedAt);
      var label = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
                  d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      var info = (m.durationMs ? _recFmtClock(m.durationMs) : 'unfinished') + ' · ' + _recFmtSize(m.bytes || 0);
      row.innerHTML = '<div class="t"><b></b><span></span></div>';
      row.querySelector('b').textContent = label;
      row.querySelector('span').textContent = info;
      var mk = (txt, title, fn) => { var b = document.createElement('button'); b.type = 'button'; b.textContent = txt; b.title = title; b.setAttribute('aria-label', title); b.onclick = fn; row.appendChild(b); };
      if (m.bytes) mk('↓', 'Download', () => _recDownload(m));
      if (m.chapters) mk('≡', 'Copy YouTube chapters', () => {
        var done = () => { if (typeof orch.showNotification === 'function') orch.showNotification('Chapters copied — paste them into the YouTube description.'); };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(m.chapters).then(done, () => prompt('YouTube chapters:', m.chapters));
        else prompt('YouTube chapters:', m.chapters);
      });
      // Delete takes two clicks (the first turns it into "Delete?")
      var del = document.createElement('button');
      del.type = 'button'; del.textContent = '×'; del.title = 'Delete from this browser'; del.setAttribute('aria-label', 'Delete from this browser');
      del.onclick = () => {
        if (del.dataset.armed) { _recDelete(m); return; }
        del.dataset.armed = '1'; del.textContent = 'Delete?'; del.classList.add('armed');
        setTimeout(() => { if (del.isConnected) { delete del.dataset.armed; del.textContent = '×'; del.classList.remove('armed'); } }, 3000);
      };
      row.appendChild(del);
      box.appendChild(row);
    });
  }

  // Every show tick: countdown / REC on everyone's screen (outside the frame, so
  // never in the video), the host's panel, the sound mix and chapters.
  function _recTick(sh, onStage, byId, presOn) {
    var now = Date.now();
    var counting = _recServer.active && now < _recServer.startedAt;
    var live = _recServer.active && !counting;
    if (sh.recCount) {
      sh.recCount.hidden = !counting;
      if (counting) sh.recCount.querySelector('big').textContent = String(Math.ceil((_recServer.startedAt - now) / 1000));
    }
    if (sh.recPill) {
      var flash = live && now < _recLiveFlashUntil && _showStage.includes(_cachedMyId);
      sh.recPill.hidden = !live;

      sh.recPill.textContent = flash ? '● You’re live — recording' : '● REC';
      sh.recPill.classList.toggle('flash', flash);
    }
    if (sh.isHost) {
      if (sh.orch && _dotconfCanRun(sh.orch)) { var c = _getCurrentDotConf(sh.orch); if (c) _recLoadList(c.displayID); }
      var sig = [_rec.state, _recServer.active ? 1 : 0, _rec.list.length, _rec.state === 'idle' ? _recSizeHint() : ''].join('|');
      if (sig !== _rec.sig) { _rec.sig = sig; _recRender(); }
    }
    if (_rec.state === 'recording') {
      _recSyncMix();
      _recWatch(onStage, byId, presOn);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Roles: host and producer (phase E)
  //
  // The show's owner can make any participant a host (on air) or producer (off
  // air, mic only). Both run the show. Their link is the guest link plus
  // "#crew=<participantDisplayID>.<key>"; it's remembered per show on this
  // device and sent with every request (X-DotConf-Crew), and the server checks
  // the key each time. The roster says who holds which role (no keys).
  //
  // Producer audio: heard by everyone — except people on stage while recording
  // (they get silent cue cards instead). Never on stage, never in the recording.
  // ─────────────────────────────────────────────────────────────────────────────

  var _crewRoles = {};          // participantDisplayID → 'host' | 'producer'
  var _ownerRole = 'host';      // the owner's own role in this show
  var _crewKeys  = {};          // participantDisplayID → key (cached for invite links)
  var CREW_STORE = 'dotconf-crew';

  function _crewStore() { try { return JSON.parse(localStorage.getItem(CREW_STORE) || '{}') || {}; } catch (_) { return {}; } }
  function _crewSave(m) { try { localStorage.setItem(CREW_STORE, JSON.stringify(m)); } catch (_) {} }
  function _crewAuthFor(confID) { return confID ? (_crewStore()[confID] || null) : null; }
  function _crewRemember(confID, auth) { if (!confID || !auth) return; var m = _crewStore(); m[confID] = auth; _crewSave(m); }

  function _dotconfIsRealUuid(s) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || '')); }

  // …/apps/conf/<account>/<show>  (also the short /.apps/ form)
  function _dotconfPathIds(pathname) {
    var parts = String(pathname || '').split('/').filter(Boolean);
    var i = parts.findIndex(x => x === 'apps' || x === '.apps');
    if (i < 0 || parts[i + 1] !== 'conf') return null;
    return { tenantId: parts[i + 2] || null, confDisplayID: parts[i + 3] || null };
  }

  // Opened with #crew=…: remember it for this show and tidy the address bar
  // (so it isn't copied along by accident).
  function _dotconfCaptureCrewFromUrl() {
    var m = /(?:^#|&)crew=([^&]+)/.exec(location.hash || '');
    if (!m) return;
    var ids = _dotconfPathIds(location.pathname);
    if (ids && ids.confDisplayID) _crewRemember(ids.confDisplayID, decodeURIComponent(m[1]));
    try { history.replaceState(null, '', location.pathname + location.search); } catch (_) {}
  }

  function _dotconfConfID(orch) { return orch && orch.currentPath && orch.currentPath[1] ? orch.currentPath[1].displayID : null; }
  function _dotconfOwnerPid(orch) { return orch && orch.currentPath && orch.currentPath[0] ? orch.currentPath[0].displayID : null; }
  function _dotconfMyCrewPid(orch) {
    var a = _crewAuthFor(_dotconfConfID(orch));
    return a && a.lastIndexOf('.') > 0 ? a.slice(0, a.lastIndexOf('.')) : null;
  }

  /** The owner, or a current host / producer of this show (the server checks the key on every action). */
  // Ownership is decided by the URL (the real UUID in the path), so it can only
  // change when the page does. Ask the platform once per page and reuse the
  // answer — the call's timers and every bar redraw read it many times.
  var _ownerMemo = { key: null, val: false, at: 0 };

  // The raw UUID of the workspace open at depth 1 — the server's proof of ownership.
  // After a reload currentPath[0] carries only the hash, so look for a saved context on
  // this device whose raw UUID hashes to it. null = this device can't prove it.
  function _dotconfListRaw(orch) {
    var seg = orch && orch.currentPath && orch.currentPath[0];
    if (!seg) return null;
    if (_dotconfIsRealUuid(seg.id)) return seg.id;
    try {
      var ctxs = (typeof orch.getLastViewedContext === 'function' && orch.getLastViewedContext('conf')) || [];
      var hash = seg.displayID || seg.id;
      var hit = ctxs.find(c => c && Array.isArray(c.path) && _dotconfIsRealUuid(c.path[0]) &&
                               orch.db && typeof orch.db.hashUUID === 'function' && orch.db.hashUUID(c.path[0]) === hash);
      return hit ? hit.path[0] : null;
    } catch (_) { return null; }
  }
  function _dotconfIsOwner(orch) {
    if (!orch || typeof orch.isDataOwner !== 'function') return false;
    var key = (orch.currentApp && orch.currentApp.id) + '|' +
              (orch.currentPath || []).map(seg => seg && (seg.id || seg.displayID)).join('/');
    // "Yes" is kept for the page; "no" is asked again after a few seconds — right after
    // an account is created the first answer can be "no" and would otherwise stick.
    if (_ownerMemo.key !== key || (!_ownerMemo.val && Date.now() - (_ownerMemo.at || 0) > 4000)) {
      _ownerMemo = { key: key, val: !!orch.isDataOwner(), at: Date.now() };
    }
    return _ownerMemo.val;
  }

  function _dotconfCanRun(orch) {
    if (!orch) return false;
    if (_dotconfIsOwner(orch)) return true;
    var pid = _dotconfMyCrewPid(orch);
    return !!pid && !!_crewRoles[pid];
  }

  function _dotconfRoleOf(orch, pid) {
    if (!pid) return 'guest';
    if (pid === _dotconfOwnerPid(orch)) return _ownerRole;
    return _crewRoles[pid] || 'guest';
  }
  function _dotconfIsProducerPid(orch, pid) { return !!orch && _dotconfRoleOf(orch, pid) === 'producer'; }
  function _dotconfIAmProducer(orch) {
    return _dotconfIsProducerPid(orch, _cachedMyId || _getMyDotConfParticipantDisplayID(orch));
  }

  // Flags the rest of the code reads: p.isProducer (off air) and p.isCrewHost (an
  // on-air host who isn't the owner). A producer-owner isn't the on-air host.
  function _dotconfApplyRoles(orch) {
    var conf = _getCurrentDotConf(orch);
    if (!conf) return;
    var owner = _dotconfOwnerPid(orch);
    (conf.participants || []).forEach(p => {
      var r = _dotconfRoleOf(orch, p.displayID);
      p.isProducer = r === 'producer';
      p.isCrewHost = r === 'host' && p.displayID !== owner;
      if (p.displayID === owner) p.isHost = r === 'host';
    });
    _dotconfTagProducerDots();
  }

  function _dotconfOnCrew(orch, crew, ownerRole) {
    _crewRoles = crew && typeof crew === 'object' ? Object.assign({}, crew) : {};
    if (ownerRole) _ownerRole = ownerRole === 'producer' ? 'producer' : 'host';
    _dotconfApplyRoles(orch);
    _dotconfApplyAudioRouting();
    if (_show) { _show.greenSig = ''; _showWake(); }
    if (typeof orch.refreshContextBar === 'function') orch.refreshContextBar();
  }

  // A producer joins with the mic only. Publishing expects audio + video, so a
  // tiny black video track stands in (nobody pulls it — producers are never on stage).
  function _dotconfBlackVideoTrack() {
    var c = document.createElement('canvas');
    c.width = 16; c.height = 9;
    c.getContext('2d').fillRect(0, 0, 16, 9);
    return c.captureStream(1).getVideoTracks()[0];
  }

  // ── Role links (owner / host / producer side) ─────────────────────────────────

  /** Get (or create) someone's host / producer link. link:true also adds the show to their DotConf list(s). */
  async function _dotconfCrewKey(orch, pid, role, opts) {
    var conf = _getCurrentDotConf(orch);
    if (!conf) return null;
    var r = await _cfApi('POST /' + conf.displayID + '/crew?tenantId=' + _getTenantId(orch),
      { participantDisplayID: pid, role: role, rotate: !!(opts && opts.rotate), link: !!(opts && opts.link) });
    if (r && r.key) _crewKeys[pid] = r.key; else delete _crewKeys[pid];
    if (r && r.role) {
      if (r.role === 'guest') delete _crewRoles[pid]; else _crewRoles[pid] = r.role;
      _dotconfApplyRoles(orch);
    }
    return r;
  }

  function _dotconfLinkFor(orch, p) {
    var base = _dotconfGuestUrl(orch);
    var role = _dotconfRoleOf(orch, p.displayID);
    if (role === 'guest' || !_crewKeys[p.displayID]) return base;
    return base + '#crew=' + encodeURIComponent(p.displayID + '.' + _crewKeys[p.displayID]);
  }

  // The link to send someone. Hosts / producers must get their private link — never the
  // guest link (it would drop them at the guest join screen). Throws if there's no key.
  async function _dotconfEnsureLink(orch, p) {
    var role = _dotconfRoleOf(orch, p.displayID);
    if (role === 'guest') return _dotconfGuestUrl(orch);
    if (!_crewKeys[p.displayID]) {
      try { await _dotconfCrewKey(orch, p.displayID, role, { link: false }); } catch (e) { console.error('[dotconf] crew key fetch failed:', e); }
    }
    if (!_crewKeys[p.displayID]) {
      var err = new Error('no-crew-key');
      err.who = p.name || 'their';
      throw err;
    }
    return _dotconfLinkFor(orch, p);
  }
  function _dotconfCrewLinkError(e) {
    _showError('Couldn’t get ' + ((e && e.who) || 'their') + '’s private link, so nothing was sent. ' +
      'The server couldn’t sign it — check the server log for “[dotconf]” messages about the signing key.');
  }

  // ── Lists: linked shows, registering an owner, "Add a show by link" ───────────

  async function _dotconfOpenLinkedShow(orch, item) {
    var raw = _dotconfListRaw(orch);
    if (!raw) { _showError('Open this from your own DotConf page.'); return; }
    try {
      var r = await _cfApi('POST /owner/link?tenantId=' + raw, { linkDisplayID: item.displayID });
      _crewRemember(r.confDisplayID, r.participantDisplayID + '.' + r.key);
      _dotconfWsDone(r.confDisplayID);   // came from your own list — it's already there
      _dotconfSetCrewHome(r.confDisplayID, location.pathname + location.search);
      var url = orch.getAppUrl([
        { id: r.tenantId, displayID: r.tenantId, asuuid: false },
        { id: r.confDisplayID, displayID: r.confDisplayID, asuuid: false }
      ]);
      location.href = url + '#crew=' + encodeURIComponent(r.participantDisplayID + '.' + r.key);
    } catch (e) {
      console.warn('[dotconf] linked show:', e);
      _showError(/\b410\b/.test(String(e && e.message))
        ? 'This show is no longer available — you were removed or given a new link. You can delete it from your list.'
        : 'Could not open this show — please try again.');
    }
  }

  function _dotconfOwnerRegister(orch) {
    if (!orch || orch.currentApp?.id !== 'conf' || orch.currentPath?.length !== 1) return;
    var raw = _dotconfListRaw(orch);   // the proof the server checks — isDataOwner() isn't needed
    if (!raw) return;
    var k = 'dotconf-registered:' + orch.currentPath[0].displayID;
    try { if (sessionStorage.getItem(k)) return; sessionStorage.setItem(k, '1'); } catch (_) {}
    _cfApi('POST /owner/register?tenantId=' + raw, {}).then(r => {
      if (r && r.added > 0) {
        if (typeof orch.showNotification === 'function') {
          orch.showNotification(r.added === 1 ? 'A show you were added to is now in your list.' : r.added + ' shows you were added to are now in your list.');
        }
        setTimeout(() => location.reload(), 1500);
      }
    }).catch(e => console.warn('[dotconf] owner register failed:', e));
  }

  function _dotconfParseShowLink(text) {
    var u;
    try { u = new URL(String(text || '').trim()); } catch (_) { return null; }
    var ids = _dotconfPathIds(u.pathname);
    var m = /(?:^#|&)crew=([^&]+)/.exec(u.hash || '');
    if (!ids || !ids.tenantId || !ids.confDisplayID || !m) return null;
    var auth = decodeURIComponent(m[1]), d = auth.lastIndexOf('.');
    if (d < 1) return null;
    return { tenantId: ids.tenantId, confDisplayID: ids.confDisplayID, participantDisplayID: auth.slice(0, d), key: auth.slice(d + 1) };
  }

  /** Owner's list page: a button that adds a show from a host / producer link. */
  function _dotconfBuildAddShowByLinkButton(orch) {
    if (!orch || orch.currentApp?.id !== 'conf' || orch.currentPath?.length !== 1) return null;
    if (!_dotconfIsOwner(orch) && !_dotconfListRaw(orch)) return null;
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = '🔗 Add a show by link';
    b.style.cssText = 'background:none;border:1px solid #b2bec3;border-radius:12px;padding:3px 10px;font-size:12px;color:#636e72;cursor:pointer;font-weight:600;margin-left:8px;';
    b.onclick = () => _dotconfOpenAddShowByLink(orch);
    return b;
  }

  function _dotconfOpenAddShowByLink(orch) {
    document.getElementById('dotconf-addlink')?.remove();
    var ov = document.createElement('div');
    ov.id = 'dotconf-addlink';
    ov.style.cssText = 'position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:16px;';
    ov.innerHTML =
      '<form role="dialog" aria-label="Add a conference by link" style="background:#fff;border-radius:12px;padding:20px;width:100%;max-width:420px;box-shadow:0 8px 32px rgba(0,0,0,.3);display:flex;flex-direction:column;gap:10px;">' +
        '<div style="font-size:16px;font-weight:700;color:#2d3436;">Add a conference by link</div>' +
        '<div style="font-size:13px;color:#636e72;">Paste the host or producer link you were sent. The conference will be added to this page.</div>' +
        '<input type="url" required placeholder="https://…#crew=…" style="padding:9px 10px;border:1px solid #dfe6e9;border-radius:8px;font-size:13px;">' +
        '<div class="err" role="alert" style="font-size:12px;color:#e03131;min-height:16px;"></div>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
          '<button type="button" class="no" style="padding:8px 14px;border-radius:8px;border:1px solid #dfe6e9;background:#fff;font-weight:600;cursor:pointer;">Cancel</button>' +
          '<button type="submit" style="padding:8px 14px;border-radius:8px;border:none;background:#4c6ef5;color:#fff;font-weight:600;cursor:pointer;">Add</button>' +
        '</div>' +
      '</form>';
    document.body.appendChild(ov);
    var form = ov.querySelector('form'), input = ov.querySelector('input'), err = ov.querySelector('.err');
    form.noValidate = true;
    var close = () => ov.remove();
    ov.querySelector('.no').onclick = close;
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    input.focus();
    form.onsubmit = async e => {
      e.preventDefault();
      var link = _dotconfParseShowLink(input.value);
      if (!link) { err.textContent = 'That isn’t a host or producer link — it should end with #crew=…'; return; }
      err.textContent = '';
      try {
        await _cfApi('POST /owner/link/add?tenantId=' + _dotconfListRaw(orch), link);
        close();
        if (typeof orch.showNotification === 'function') orch.showNotification('Show added to your list.');
        setTimeout(() => location.reload(), 800);
      } catch (ex) {
        var msg = String(ex && ex.message);
        err.textContent = /\b409\b/.test(msg) ? 'You already have this show.'
          : /\b404\b/.test(msg) ? 'That link doesn’t work any more — ask for a new one.'
          : 'Could not add the show — please try again.';
      }
    };
  }

  // A host / producer (not the owner) adds a participant: the platform's own save
  // needs the owner's account, so it goes through the server instead.
  async function _dotconfCrewAddParticipant(orch, form) {
    var conf = _getCurrentDotConf(orch);
    var fd = new FormData(form);
    var body = {
      name: String(fd.get('name') || '').trim(), title: String(fd.get('title') || '').trim(),
      contactemail: String(fd.get('contactemail') || '').trim(), contactphone: String(fd.get('contactphone') || '').trim(),
      role: String(fd.get('role') || 'guest')
    };
    if (body.name.length < 2) throw new Error('Please enter a name.');
    var modal = document.getElementById('add-modal');
    if (modal) modal.style.display = 'none';
    var row = await _cfApi('POST /' + conf.displayID + '/participant/add?tenantId=' + _getTenantId(orch), body);
    if (!conf.participants) conf.participants = [];
    if (!conf.participants.some(p => p.displayID === row.displayID)) conf.participants.push(row);
    orch.render();
    return row;
  }

  // ── Cue cards ─────────────────────────────────────────────────────────────────

  var CUE_PRESETS = ['Wrap up', '1 minute left', 'Speak up', 'Look at the camera', 'Go to break'];
  var _cueTimer = null;

  async function _dotconfSendCue(orch, to, text) {
    var conf = _getCurrentDotConf(orch);
    text = String(text || '').trim().slice(0, 140);
    if (!conf || !text) return;
    var me = (conf.participants || []).find(p => p.displayID === _cachedMyId);
    try {
      await _cfApi('POST /' + conf.displayID + '/cue?tenantId=' + _getTenantId(orch),
        { to: to, text: text, from: _dotconfIAmProducer(orch) ? 'Producer' : ((me && me.name) || 'Host') });
      if (typeof orch.showNotification === 'function') orch.showNotification('Cue card sent.');
    } catch (e) {
      console.error('[dotconf] cue failed:', e);
      _showError('Could not send the cue card.');
    }
  }

  function _dotconfOnCue(orch, d) {
    if (!d || !d.text || !_show) return;
    var me = _cachedMyId;
    var hostId = _getHostDisplayID(orch);
    var forMe = d.to === me || (d.to === 'stage' && _showStage.includes(me)) || (d.to === 'host' && me && me === hostId);
    if (!forMe) return;
    var card = _show.cue;
    card.querySelector('.t').textContent = d.text;
    card.querySelector('.f').textContent = 'Cue from ' + (d.from || 'the producer');
    card.hidden = false;
    card.classList.remove('in'); void card.offsetWidth; card.classList.add('in');
    clearTimeout(_cueTimer);
    _cueTimer = setTimeout(() => { card.hidden = true; }, 8000);
  }

  function _dotconfRenderCueComposer(sh) {
    var box = sh.cueBox;
    if (!box) return;
    var orch = sh.orch, conf = _getCurrentDotConf(orch);
    var onStage = _showStage.filter(pid => pid !== PRES_ID && pid !== _cachedMyId);
    var sig = [sh.cueOpen ? 1 : 0, onStage.join(','), _getHostDisplayID(orch)].join('|');
    if (sig === sh.cueSig) return;
    sh.cueSig = sig;
    var keep = box.querySelector('input') ? box.querySelector('input').value : '';
    var keepTo = box.querySelector('select') ? box.querySelector('select').value : 'stage';
    box.innerHTML = '';
    var head = document.createElement('button');
    head.type = 'button'; head.className = 'dcs-cuehead';
    head.setAttribute('aria-expanded', sh.cueOpen ? 'true' : 'false');
    head.innerHTML = '<span>💬 Cue card</span><span>' + (sh.cueOpen ? '▾' : '▸') + '</span>';
    head.onclick = () => { sh.cueOpen = !sh.cueOpen; sh.cueSig = ''; _dotconfRenderCueComposer(sh); };
    box.appendChild(head);
    if (!sh.cueOpen) return;
    var byId = {};
    ((conf && conf.participants) || []).forEach(p => { byId[p.displayID] = p; });
    var sel = document.createElement('select');
    sel.setAttribute('aria-label', 'Send to');
    var opt = (v, l) => { var o = document.createElement('option'); o.value = v; o.textContent = l; sel.appendChild(o); };
    opt('stage', 'Everyone on stage');
    var hostId = _getHostDisplayID(orch);
    if (hostId && hostId !== _cachedMyId) opt('host', 'The host');
    onStage.forEach(pid => { if (pid !== hostId) opt(pid, (byId[pid] && byId[pid].name) || 'Guest'); });
    sel.value = [...sel.options].some(o => o.value === keepTo) ? keepTo : 'stage';
    var chips = document.createElement('div');
    chips.className = 'dcs-cuechips';
    CUE_PRESETS.forEach(t => {
      var c = document.createElement('button');
      c.type = 'button'; c.textContent = t;
      c.onclick = () => _dotconfSendCue(orch, sel.value, t);
      chips.appendChild(c);
    });
    var form = document.createElement('form');
    form.className = 'dcs-cueform';
    var input = document.createElement('input');
    input.type = 'text'; input.maxLength = 140; input.placeholder = 'Or type a cue…'; input.value = keep;
    input.setAttribute('aria-label', 'Cue card text');
    var send = document.createElement('button');
    send.type = 'submit'; send.textContent = 'Send';
    form.append(input, send);
    form.onsubmit = e => { e.preventDefault(); if (!input.value.trim()) return; _dotconfSendCue(orch, sel.value, input.value); input.value = ''; };
    box.append(sel, chips, form);
  }

  // "Producer is talking" — for anyone who can hear a producer right now.
  function _dotconfProducerTalking(sh, conf) {
    if (!sh.ptalk) return;
    var orch = sh.orch, talking = null;
    ((conf && conf.participants) || []).forEach(p => {
      if (talking || p.displayID === _cachedMyId || !_dotconfIsProducerPid(orch, p.displayID)) return;
      var el = _audioEls.get(p.displayID);
      if (el && !el.muted && _speakingConfirmed[p.displayID]) talking = p;
    });
    sh.ptalk.hidden = !talking;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Remote audio
  //
  // Each remote participant's audio track plays through its own hidden <audio>
  // element, so it can be switched on or off per person:
  //   call mode — everyone audible
  //   show mode — on-stage voices audible to all; off-stage voices audible to
  //               everyone else off stage, hosts included (so a host who hasn't
  //               gone on yet can greet people and check sound). Producers hear
  //               everyone. The stage never hears the green room.
  // ─────────────────────────────────────────────────────────────────────────────

  var _audioEls = new Map();   // participantDisplayID → <audio>
  var _audioBox = null;

  function _dotconfAttachAudio(pid, track) {
    if (!pid || !track || pid === _cachedMyId) return;
    if (!_audioBox) {
      _audioBox = document.createElement('div');
      _audioBox.id = 'dotconf-audio';
      _audioBox.hidden = true;
      document.body.appendChild(_audioBox);
    }
    var el = _audioEls.get(pid);
    if (!el) {
      el = document.createElement('audio');
      el.autoplay = true;
      el.setAttribute('playsinline', '');
      _audioBox.appendChild(el);
      _audioEls.set(pid, el);
    }
    var cur = el.srcObject && el.srcObject.getAudioTracks()[0];
    if (cur !== track) el.srcObject = new MediaStream([track]);
    track.addEventListener('ended', () => _dotconfDropAudio(pid, track));
    _dotconfApplyAudioRouting();
    var p = el.play();
    if (p && p.catch) p.catch(e => console.warn('[dotconf] audio play blocked for', pid, e && e.name));
  }

  function _dotconfDropAudio(pid, track) {
    var el = _audioEls.get(pid);
    if (!el) return;
    var cur = el.srcObject && el.srcObject.getAudioTracks()[0];
    if (track && cur && cur !== track) return; // a newer track replaced it
    el.srcObject = null;
    el.remove();
    _audioEls.delete(pid);
  }

  function _dotconfApplyAudioRouting() {
    var show = _showMode === 'show';
    var meOnStage = _showStage.includes(_cachedMyId);
    var iAmProducer = !!(_showOrch && _dotconfIAmProducer(_showOrch));
    var recording = !!_recServer.active;   // from the countdown on
    _audioEls.forEach((el, pid) => {
      var audible = true;
      if (show) {
        var theyOnStage = _showStage.includes(pid);
        if (_showOrch && _dotconfIsProducerPid(_showOrch, pid)) {
          // Producer: heard by everyone — except the stage while recording (cue cards instead)
          audible = !(recording && meOnStage);
        } else if (!theyOnStage) {
          audible = iAmProducer || !meOnStage;   // off stage ↔ off stage; producers hear it all
        }
      }
      el.muted = !audible;
    });
  }

  function _dotconfAudioTeardown() {
    _audioEls.forEach(el => { el.srcObject = null; el.remove(); });
    _audioEls.clear();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Brand kit (phase B)
  //
  // The channel's look for a show: header band (logo, show name, episode title),
  // footer band (scrolling ticker, social handle), stage background, a frame
  // overlay (transparent PNG over the whole frame) and name banners when someone
  // comes on stage. Everything is drawn INSIDE the stage frame, so it is part of
  // the recording, and every screen draws the same thing.
  //
  //   Channel default — saved on the host's record, used by every show.
  //   This episode    — a full copy saved on the conference; replaces the default
  //                     for this show only. "Use channel default" removes it.
  // Images are compressed in the browser and stored inside the kit (no file server).
  // ─────────────────────────────────────────────────────────────────────────────

  var BRAND_DEFAULT = {
    showName: '', accent: '#ff7a45', stageBg: 'light',
    // Band heights are % of the frame height; 0 removes the band.
    // footer.style: 'block' (handle in an accent block, tinted ticker), 'accent' (matches the header), 'light'.
    header: { height: 10 }, footer: { height: 7, ticker: '', social: '', style: 'block' },
    // Where the logo sits over the video when there is no header.
    logoCorner: 'tr',
    lowerThirds: true, logo: null, bgImage: null, overlay: null,
    // Graphics: "bands" (header + footer strips) or "anim" (full-frame stage, pieces come and go).
    graphics: { style: 'bands', pace: 'calm', tickerSize: 'm' }
  };
  var BRAND_COLORS = ['#ff7a45', '#e64980', '#7c5cff', '#1c7ed6', '#2f9e44', '#e0b000', '#2d3436'];
  var BRAND_IMAGE_MAX = 450 * 1024;   // per image, after compression

  var _brand = { channel: null, episode: null, version: -1, confID: null, loading: null };

  function _brandMerge(base, over) {
    var out = JSON.parse(JSON.stringify(base));
    Object.keys(over || {}).forEach(k => {
      var v = over[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object') out[k] = Object.assign({}, out[k], v);
      else if (v !== undefined) out[k] = v;
    });
    return out;
  }

  // Band heights in % of frame height. Older kits used an on/off switch — off means 0.
  function _brandHeaderPct(kit) {
    var h = kit.header || {};
    if (h.on === false) return 0;
    var v = Number(h.height); if (!isFinite(v)) v = BRAND_DEFAULT.header.height;
    return v < 3 ? 0 : Math.min(18, v);
  }
  function _brandFooterPct(kit) {
    var f = kit.footer || {};
    if (f.on === false) return 0;
    var v = Number(f.height); if (!isFinite(v)) v = BRAND_DEFAULT.footer.height;
    return v < 3 ? 0 : Math.min(12, v);
  }

  // The kit in use for this conference: episode copy if there is one, else the channel default,
  // with the Graphics card's live settings and mid-show text edits on top.
  function _brandEffective(conf) {
    var kit = _brandMerge(BRAND_DEFAULT, _brand.episode || _brand.channel || {});
    kit.episodeTitle = (_brand.episode && _brand.episode.episodeTitle) || '';
    kit.fallbackName = (conf && conf.name) || '';   // shown only until a show name is set
    kit.gfx = _brandGfx(kit, !!(_gfx && _gfx.paused));
    return kit;
  }

  function _brandGfx(kit, paused) {
    var g = (kit && kit.graphics) || {};
    return { style: g.style === 'anim' ? 'anim' : 'bands', pace: g.pace === 'lively' ? 'lively' : 'calm',
             size: g.tickerSize === 's' || g.tickerSize === 'l' ? g.tickerSize : 'm', paused: !!paused };
  }
  var _gfxLive = { style: 'bands', pace: 'calm' };   // what the live stage is showing (set by _brandApply)

  // ── Graphics card (Show controls) ──────────────────────────────────────────
  async function _dotconfSetGraphics(orch, patch) {
    var conf = _getCurrentDotConf(orch);
    if (!conf || !_dotconfCanRun(orch)) return;
    var me = (conf.participants || []).find(p => p.displayID === _cachedMyId);
    var body = Object.assign({}, patch, { by: (me && me.name) || '' });
    try {
      var g = await _cfApi('POST /' + conf.displayID + '/graphics?tenantId=' + _getTenantId(orch), body);
      if (g) _dotconfOnGraphics(orch, g);
    } catch (e) {
      console.error('[dotconf] graphics change failed:', e);
      _showError('Could not change the graphics — please try again.');
    }
  }

  function _gfxAgo(at) {
    var s = Math.max(0, Math.round((_gfxNow() - at) / 1000));
    return s < 45 ? 'just now' : s < 90 ? '1 min ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago';
  }

  // Show controls: one slim row — what the graphics are doing, and Pause. Everything
  // else about the look lives in the brand kit (Graphics section).
  function _dotconfRenderGfxCard(sh) {
    var box = sh && sh.gfxBox;
    if (!box || !sh.isHost) return;
    var g = _gfx || {}, paused = !!g.paused;
    var conf = _getCurrentDotConf(sh.orch);
    // Nothing to show or pause until a brand kit has been saved for this channel or episode.
    var setUp = !!(_brand && (_brand.channel || _brand.episode));
    var gx = _brandGfx(_brandEffective(conf), paused);
    var summary = !setUp ? 'Not set up' : gx.style === 'anim' ? 'Animated · ' + (gx.pace === 'lively' ? 'Lively' : 'Calm') : 'Static bands';
    var sub = setUp && paused ? 'Paused' + (g.pausedBy ? ' by ' + g.pausedBy : '') + ' · ' + _gfxAgo(g.pausedAt || 0) : '';
    var sig = [setUp, summary, paused, sub].join('|');
    if (sig === sh.gfxSig) return;
    sh.gfxSig = sig;
    sh.gfxNextEl = null;
    var orch = sh.orch;
    box.className = 'dcs-gfxbox' + (setUp && paused ? ' paused' : '') + (setUp ? '' : ' off');
    box.innerHTML = '<button type="button" class="g-open" title="Change the look in the brand kit"><b>Graphics</b><span></span></button>' +
      '<span class="g-sub"></span><button type="button" class="g-sw" role="switch" aria-label="Pause graphics"></button>';
    box.querySelector('.g-open span').textContent = summary;
    box.querySelector('.g-open').setAttribute('aria-label', setUp ? 'Graphics: ' + summary + ' — open the brand kit' : 'Graphics not set up — set them up in the brand kit');
    box.querySelector('.g-open').title = setUp ? 'Change the look in the brand kit' : 'Set up your show’s graphics in the brand kit';
    box.querySelector('.g-open').onclick = () => _dotconfOpenBrandKit(orch, { section: 'graphics' });
    var subEl = box.querySelector('.g-sub');
    subEl.textContent = sub; subEl.hidden = !sub;
    var sw = box.querySelector('.g-sw');
    if (!setUp) {
      sw.remove();
      var su = document.createElement('button');
      su.type = 'button'; su.className = 'g-setup'; su.textContent = 'Set up';
      su.onclick = () => _dotconfOpenBrandKit(orch, { section: 'graphics' });
      box.appendChild(su);
      return;
    }
    sw.setAttribute('aria-checked', paused ? 'true' : 'false');
    sw.title = paused ? 'Resume graphics' : 'Pause graphics — for a monologue or a serious moment';
    sw.onclick = () => _dotconfSetGraphics(orch, { paused: !paused });
  }

  function _dotconfGfxNextLabel(sh, st) {
    var el = sh.gfxNextEl;
    if (!el) return;
    var txt;
    if (_gfx.paused) txt = '<b>Paused</b> — nothing comes out until you resume';
    else {
      var now = st.ident ? 'Show name' : st.ticker ? 'Ticker' : st.social ? 'Handle' : '';
      var next = [['Show name', st.plan.L], ['Ticker', st.tickAt], ['Handle', st.socAt]]
        .filter(([n]) => n !== now)
        .map(([n, at]) => [n, at > st.c ? at - st.c : at + st.plan.L - st.c]).sort((a, b) => a[1] - b[1])[0];
      var secs = Math.round(next[1]);
      txt = (now ? '<b>On now:</b> ' + now + ' · ' : '') + '<b>Next:</b> ' + next[0] + ' in ' + (secs < 60 ? secs + 's' : Math.round(secs / 60) + ' min');
    }
    if (el.innerHTML !== txt) el.innerHTML = txt;
  }

  // ── Stage graphics: shared state (Graphics card) and the animated pieces ─────
  // Everyone gets the same state from the server and lines their clock up with it,
  // so each piece comes out at the same moment on every screen and in the recording.
  var _gfx = {};
  var _gfxOffset = 0;          // server clock − this clock (ms)
  var _gfxTimer = null;
  function _gfxNow() { return Date.now() + _gfxOffset; }

  function _dotconfOnGraphics(orchestrator, g) {
    if (!g || typeof g !== 'object') return;
    if (g.now) _gfxOffset = g.now - Date.now();
    _gfx = g;
    if (_show) _show.gfxPass = 0;
    var conf = _getCurrentDotConf(orchestrator);
    if (_show && conf) _brandApply(_show.frame, _brandEffective(conf));
    if (_show) { _show.gfxSig = ''; _dotconfRenderGfxCard(_show); }
    _gfxEnsureTimer();
  }

  function _gfxEnsureTimer() {
    clearInterval(_gfxTimer); _gfxTimer = null;
    if (_show && _gfxLive.style === 'anim') { _gfxTick(); _gfxTimer = setInterval(_gfxTick, 500); }
    else _gfxTick();   // clears any piece left out
  }

  // The rhythm, in seconds from when it (re)started. Calm: show name every 5 min, the
  // ticker and handle in between; Lively packs the same into 2½ min. Every other round
  // swaps the ticker and handle so it doesn't feel mechanical.
  var GFX_PLAN = { calm: { L: 300, ident: 9, a: 40, b: 160, social: 12 }, lively: { L: 150, ident: 8, a: 25, b: 85, social: 10 } };

  function _gfxTickerPass(frame) {
    var tk = frame && frame.querySelector('.dcs-gfx .g-tv'), sp = tk && tk.firstChild;
    if (!sp) return 15;
    var speed = Math.max(60, frame.clientHeight * 0.12);   // px / s, scales with the stage
    return Math.max(10, (tk.clientWidth + sp.scrollWidth) / speed);
  }

  function _gfxTick() {
    var sh = _show;
    if (!sh || !sh.frame || _gfxLive.style !== 'anim') {
      clearInterval(_gfxTimer); _gfxTimer = null;
      var old = sh && sh.frame && sh.frame.querySelector(':scope > .dcs-gfx');
      if (old) old.classList.remove('on-ident', 'on-ticker', 'on-social');
      return;
    }
    var box = sh.frame.querySelector(':scope > .dcs-gfx');
    if (!box) return;
    var plan = GFX_PLAN[_gfxLive.pace === 'lively' ? 'lively' : 'calm'];
    var now = _gfxNow();
    var t = Math.max(0, (now - (_gfx.startedAt || now)) / 1000);
    var round = Math.floor(t / plan.L), c = t - round * plan.L;
    var pass = sh.gfxPass || (sh.gfxPass = _gfxTickerPass(sh.frame));
    var tickAt = round % 2 ? plan.b : plan.a, socAt = round % 2 ? plan.a : plan.b;
    var ident = c < plan.ident;
    var ticker = c >= tickAt && c < tickAt + pass + 0.8;
    var social = c >= socAt && c < socAt + plan.social;
    // An edit brings its piece out right away (just that piece, for one go).
    var cue = _gfx.cue;
    if (cue && cue.at && cue.at >= (_gfx.startedAt || 0) && now - cue.at < (cue.piece === 'ticker' ? (pass + 0.8) : cue.piece === 'social' ? plan.social : plan.ident) * 1000) {
      ident = cue.piece === 'ident'; ticker = cue.piece === 'ticker'; social = cue.piece === 'social';
    }
    if (_gfx.paused) ident = ticker = social = false;
    // The bottom belongs to name banners and to slides: the ticker and handle sit those out.
    var l3 = sh.frame.querySelector('.dcs-l3.show');
    if (l3 || (_showStage.includes(PRES_ID) && sh.pres) || _showSpot) { ticker = false; social = false; }
    box.classList.toggle('on-ident', ident);
    box.classList.toggle('on-social', social);
    if (ticker !== box.classList.contains('on-ticker')) {
      box.classList.toggle('on-ticker', ticker);
      var tv = box.querySelector('.g-tv span');
      if (ticker && tv) {   // restart the scroll from the right edge, one pass
        sh.gfxPass = _gfxTickerPass(sh.frame);
        tv.style.setProperty('--gcw', box.querySelector('.g-tv').clientWidth + 'px');
        tv.style.animation = 'none'; void tv.offsetWidth;
        tv.style.animation = 'dcsGfxTick ' + sh.gfxPass.toFixed(1) + 's linear 0.5s 1 both';
      }
    }
    _dotconfGfxNextLabel(sh, { ident: ident, ticker: ticker, social: social, c: c, plan: plan, tickAt: tickAt, socAt: socAt, pass: pass });
  }

  // Console: __dotconfBrand() — what the server sent back, with image sizes instead of image data.
  function _dotconfBrandSummary(k) {
    if (!k) return null;
    var o = JSON.parse(JSON.stringify(k));
    ['logo', 'bgImage', 'overlay'].forEach(f => { if (o[f]) o[f] = Math.round(o[f].length * 0.75 / 1024) + ' KB image'; });
    return o;
  }
  window.__dotconfBrand = () => ({
    channel: _dotconfBrandSummary(_brand.channel), episode: _dotconfBrandSummary(_brand.episode),
    version: _brand.version, liveStage: _show && _show.stage ? _show.stage.className : '(no show on screen)'
  });

  async function _dotconfLoadBrand(orchestrator, force) {
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    if (!force && _brand.confID === conf.displayID && _brand.version >= 0) return;
    if (_brand.loading) return _brand.loading;
    _brand.loading = (async () => {
      try {
        var r = await _cfApi('GET /' + conf.displayID + '/brandkit?tenantId=' + _getTenantId(orchestrator));
        var asObj = v => { if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return null; } } return v || null; };
        _brand.channel = asObj(r.channel);
        _brand.episode = asObj(r.episode);
        _brand.version = r.version || 0;
        _brand.confID = conf.displayID;
        if (_show) _brandApply(_show.frame, _brandEffective(conf));
      } catch (e) {
        console.warn('[dotconf] brand kit load failed:', e);
      } finally {
        _brand.loading = null;
      }
    })();
    return _brand.loading;
  }

  // ── Renderer — shared by the live show and the editor preview ─────────────────
  // frame: an element sized to 16:9 that contains a .dcs-stage child.
  function _brandApply(frame, kit) {
    if (!frame) return;
    var stage = frame.querySelector('.dcs-stage');
    var hdr = frame.querySelector(':scope > .dcs-hdr');
    var ftr = frame.querySelector(':scope > .dcs-ftr');
    var ovl = frame.querySelector(':scope > .dcs-ovl');
    if (!hdr) {
      hdr = document.createElement('div');
      hdr.className = 'dcs-hdr';
      hdr.innerHTML = '<div class="dcs-logo"></div><div class="dcs-sn"></div><div class="dcs-et"></div><div class="dcs-rec" hidden><i></i>REC</div>';
      frame.insertBefore(hdr, stage);
    }
    if (!ftr) {
      ftr = document.createElement('div');
      ftr.className = 'dcs-ftr';
      ftr.innerHTML = '<div class="dcs-soc"></div><div class="dcs-tick"><span></span></div>';
      frame.appendChild(ftr);
    }
    // The set behind the people (follow mode only): faint light beams + a floor arc,
    // and a soft key light that glides to whoever is speaking. First in the stage,
    // so everything else draws over it.
    if (!stage.querySelector(':scope > .dcs-set')) {
      var set = document.createElement('div');
      set.className = 'dcs-set';
      set.setAttribute('aria-hidden', 'true');
      set.innerHTML = '<i></i><i></i><i></i><b></b>';
      stage.insertBefore(set, stage.firstChild);
      var key = document.createElement('div');
      key.className = 'dcs-key';
      key.setAttribute('aria-hidden', 'true');
      stage.insertBefore(key, set.nextSibling);
    }
    // Animated graphics: the pieces float over a full-frame stage.
    var gfxBox = frame.querySelector(':scope > .dcs-gfx');
    if (!gfxBox) {
      gfxBox = document.createElement('div');
      gfxBox.className = 'dcs-gfx';
      gfxBox.setAttribute('aria-hidden', 'true');
      gfxBox.innerHTML = '<div class="g-id"><div class="g-logo"></div><div class="g-pill"><span class="g-sn"></span><span class="g-et"></span></div></div>' +
        '<div class="g-tick"><b class="g-tlogo"></b><div class="g-tv"><span></span></div></div><div class="g-soc"></div>';
      frame.appendChild(gfxBox);
    }
    // Shown while nobody is on stage: the show's own title card.
    var slate = stage.querySelector(':scope > .dcs-slate');
    if (!slate) {
      slate = document.createElement('div');
      slate.className = 'dcs-slate';
      slate.innerHTML = '<div class="lg"></div><div class="sn"></div><div class="bar"></div><div class="et"></div><div class="soon"><i></i>Starting soon</div>';
      stage.appendChild(slate);
    }
    if (!ovl) {
      ovl = document.createElement('div');
      ovl.className = 'dcs-ovl';
      frame.appendChild(ovl);
    }
    var flogo = stage.querySelector(':scope > .dcs-flogo');
    if (!flogo) {
      flogo = document.createElement('div');
      flogo.className = 'dcs-flogo';
      stage.appendChild(flogo);
    }
    if (!stage.querySelector('.dcs-l3')) {
      var l3 = document.createElement('div');
      l3.className = 'dcs-l3';
      l3.innerHTML = '<div class="n"></div><div class="r"></div>';
      stage.appendChild(l3);
    }

    frame.style.setProperty('--acc', kit.accent || BRAND_DEFAULT.accent);
    var gx = kit.gfx || _brandGfx(kit, false);
    if (_show && frame === _show.frame) {
      var was = _gfxLive.style;
      _gfxLive = { style: gx.style, pace: gx.pace };
      if (was !== gx.style) setTimeout(_gfxEnsureTimer, 0);
    }
    frame.classList.toggle('dcs-anim', gx.style === 'anim');
    frame.classList.toggle('dcs-gfx-paused', !!gx.paused);
    frame.style.setProperty('--tk', gx.size === 's' ? '0.85' : gx.size === 'l' ? '1.25' : '1');

    // Header — the height slider decides; 0 removes it
    var hPct = _brandHeaderPct(kit);
    var hOn = hPct > 0;
    hdr.style.height = hPct + '%';
    hdr.style.display = hOn ? '' : 'none';
    var logo = hdr.querySelector('.dcs-logo');
    // The show name replaces the conference name; without one, the conference name stands in.
    var sn = kit.showName || kit.fallbackName || '';
    if (kit.logo) { logo.style.backgroundImage = 'url(' + kit.logo + ')'; logo.textContent = ''; }
    else { logo.style.backgroundImage = ''; logo.textContent = _brandInitials(sn || kit.episodeTitle); }
    logo.style.display = (kit.logo || sn || kit.episodeTitle) ? '' : 'none';
    hdr.querySelector('.dcs-sn').textContent = sn;
    hdr.querySelector('.dcs-sn').style.display = sn ? '' : 'none';
    hdr.querySelector('.dcs-et').textContent = kit.episodeTitle || '';
    hdr.classList.toggle('has-sn', !!sn && !!kit.episodeTitle);

    // Animated pieces' content
    var gl = gfxBox.querySelector('.g-logo');
    if (kit.logo) { gl.style.backgroundImage = 'url(' + kit.logo + ')'; gl.textContent = ''; gl.classList.add('img'); }
    else { gl.style.backgroundImage = ''; gl.textContent = _brandInitials(sn || kit.episodeTitle) || '•'; gl.classList.remove('img'); }
    gfxBox.querySelector('.g-sn').textContent = sn;
    gfxBox.querySelector('.g-sn').style.display = sn ? '' : 'none';
    gfxBox.querySelector('.g-et').textContent = kit.episodeTitle || '';
    gfxBox.querySelector('.g-et').style.display = kit.episodeTitle ? '' : 'none';
    gfxBox.querySelector('.g-tlogo').textContent = _brandInitials(sn) || '';
    var gtv = gfxBox.querySelector('.g-tv span');
    if (gtv.textContent !== (kit.footer.ticker || '')) gtv.textContent = (kit.footer.ticker || '').replace(/\s+[·|•]\s+/g, '   •   ');
    gfxBox.querySelector('.g-tick').style.display = kit.footer.ticker ? '' : 'none';
    gfxBox.querySelector('.g-soc').textContent = kit.footer.social || '';
    gfxBox.querySelector('.g-soc').style.display = kit.footer.social ? '' : 'none';

    // Slate
    var sl = slate.querySelector('.lg');
    if (kit.logo) { sl.style.backgroundImage = 'url(' + kit.logo + ')'; sl.textContent = ''; sl.classList.add('img'); }
    else { sl.style.backgroundImage = ''; sl.textContent = _brandInitials(sn || kit.episodeTitle); sl.classList.remove('img'); }
    sl.style.display = (kit.logo || sn || kit.episodeTitle) ? '' : 'none';
    slate.querySelector('.sn').textContent = sn;
    slate.querySelector('.sn').style.display = sn ? '' : 'none';
    slate.querySelector('.et').textContent = kit.episodeTitle || '';
    slate.querySelector('.et').style.display = kit.episodeTitle ? '' : 'none';

    // Footer
    var fPct = _brandFooterPct(kit);
    ftr.style.height = fPct + '%';
    ftr.style.display = fPct > 0 ? '' : 'none';
    var fs = kit.footer.style === 'accent' || kit.footer.style === 'light' ? kit.footer.style : 'block';
    ftr.className = 'dcs-ftr st-' + fs;
    var tick = ftr.querySelector('.dcs-tick span');
    var tickText = kit.footer.ticker || '';
    if (tick.dataset.sig !== tickText) {   // rebuild only on change, so the scroll doesn't restart
      tick.dataset.sig = tickText;
      tick.textContent = '';
      // Messages separated by · | or • get an accent dot between them.
      tickText.split(/\s+[·|•]\s+/).filter(Boolean).forEach((part, i) => {
        if (i) { var dot = document.createElement('i'); dot.setAttribute('aria-hidden', 'true'); tick.appendChild(dot); }
        tick.appendChild(document.createTextNode(part));
      });
    }
    ftr.querySelector('.dcs-tick').style.visibility = tickText ? '' : 'hidden';
    var soc = ftr.querySelector('.dcs-soc');
    soc.textContent = kit.footer.social || '';
    soc.style.display = kit.footer.social ? '' : 'none';

    // Stage background
    stage.classList.remove('bg-light', 'bg-dark', 'bg-accent', 'bg-image');
    var bg = kit.stageBg === 'image' && kit.bgImage ? 'image' : (kit.stageBg === 'image' ? 'light' : kit.stageBg || 'light');
    stage.classList.add('bg-' + bg);
    stage.style.backgroundImage = bg === 'image' ? 'url(' + kit.bgImage + ')' : '';
    frame.classList.toggle('dcs-dark', bg !== 'light');   // white text on the slate, brighter key light

    // Overlay
    ovl.style.backgroundImage = kit.overlay ? 'url(' + kit.overlay + ')' : '';
    ovl.style.display = kit.overlay ? '' : 'none';

    // No header but a logo was uploaded → the logo sits over the video in a top corner
    var floatLogo = !hOn && !!kit.logo;
    flogo.style.display = floatLogo ? '' : 'none';
    flogo.style.backgroundImage = floatLogo ? 'url(' + kit.logo + ')' : '';
    flogo.classList.toggle('tl', kit.logoCorner === 'tl');

    frame._brandKit = kit;
  }

  function _brandInitials(s) {
    s = String(s || '').replace(/^the\s+/i, '').trim();
    return s.split(/\s+/).map(w => w[0] || '').join('').slice(0, 2).toUpperCase() || '';
  }

  var _brandL3Timer = null;
  function _brandLowerThird(frame, name, title) {
    if (!frame || !frame._brandKit || frame._brandKit.lowerThirds === false || !name) return;
    var l3 = frame.querySelector('.dcs-l3');
    if (!l3) return;
    l3.querySelector('.n').textContent = name;
    var r = l3.querySelector('.r');
    r.textContent = title || '';
    r.style.display = title ? '' : 'none';
    l3.classList.add('show');
    clearTimeout(_brandL3Timer);
    _brandL3Timer = setTimeout(() => l3.classList.remove('show'), 4200);
  }

  // Styles for the branded frame (live show + editor preview).
  function _brandEnsureStyle() {
    if (document.getElementById('dotconf-brand-style')) return;
    var st = document.createElement('style');
    st.id = 'dotconf-brand-style';
    st.textContent = [
      '.dcs-frame{--acc:#ff7a45;--fh:450px;display:flex;flex-direction:column}',
      '.dcs-frame .dcs-stage{position:relative;flex:1;min-height:0;overflow:hidden}',
      // Studio set: soft overhead light, a darker floor from 76% down, and a light vignette.
      '.dcs-stage.bg-light{background:radial-gradient(ellipse 75% 80% at 50% 45%,rgba(20,26,44,0) 60%,rgba(20,26,44,.10) 100%),' +
        'radial-gradient(ellipse 62% 75% at 50% -8%,rgba(255,255,255,.95) 0%,rgba(255,255,255,0) 70%),' +
        'linear-gradient(180deg,color-mix(in srgb,var(--acc) 4%,#f6f7fb) 0%,color-mix(in srgb,var(--acc) 9%,#e9ecf3) 76%,color-mix(in srgb,var(--acc) 12%,#dde1ea) 76%,color-mix(in srgb,var(--acc) 16%,#cfd4df) 100%)}',
      '.dcs-stage.bg-dark{background:radial-gradient(ellipse 75% 80% at 50% 45%,rgba(0,0,0,0) 55%,rgba(0,0,0,.38) 100%),' +
        'radial-gradient(ellipse 60% 70% at 50% -10%,rgba(255,255,255,.08) 0%,rgba(255,255,255,0) 70%),' +
        'linear-gradient(180deg,color-mix(in srgb,var(--acc) 8%,#161c30) 0%,color-mix(in srgb,var(--acc) 12%,#1c2338) 76%,color-mix(in srgb,var(--acc) 10%,#10152a) 76%,#0a0d18 100%)}',
      '.dcs-stage.bg-accent{background:radial-gradient(ellipse 75% 80% at 50% 45%,rgba(0,0,0,0) 55%,rgba(0,0,0,.22) 100%),' +
        'radial-gradient(ellipse at 50% 40%,color-mix(in srgb,var(--acc) 55%,#fff) 0%,color-mix(in srgb,var(--acc) 80%,#1a1030) 85%)}',
      '.dcs-stage.bg-image{background-size:cover;background-position:center}',
      '.dcs-stage.bg-dark .dcs-empty,.dcs-stage.bg-accent .dcs-empty,.dcs-stage.bg-image .dcs-empty{color:rgba(255,255,255,.7)}',
      '.dcs-stage.bg-dark .dcs-empty b,.dcs-stage.bg-accent .dcs-empty b,.dcs-stage.bg-image .dcs-empty b{color:#fff}',
      // Set pieces and key light (follow mode only; never over a background image)
      '.dcs-set{position:absolute;inset:0;pointer-events:none;opacity:0;transition:opacity .8s}',
      '.dcs-stage.follow .dcs-set{opacity:1}',
      '.dcs-stage.bg-image .dcs-set{display:none}',
      '.dcs-set i{position:absolute;top:-30%;width:13%;height:160%;transform-origin:50% 0;background:linear-gradient(180deg,rgba(255,255,255,.35),rgba(255,255,255,0) 75%)}',
      '.dcs-set i:nth-child(1){left:12%;transform:rotate(-18deg)}',
      '.dcs-set i:nth-child(2){left:43.5%}',
      '.dcs-set i:nth-child(3){left:75%;transform:rotate(18deg)}',
      '.dcs-frame.dcs-dark .dcs-set i{background:linear-gradient(180deg,rgba(255,255,255,.045),rgba(255,255,255,0) 75%)}',
      '.dcs-set b{position:absolute;left:-12.5%;top:73.5%;width:125%;aspect-ratio:1;border-radius:50%;border:max(1px,calc(var(--fh)*.003)) solid color-mix(in srgb,var(--acc) 18%,transparent);box-sizing:border-box}',
      '.dcs-key{position:absolute;left:0;top:0;width:calc(var(--fh)*1.14);height:calc(var(--fh)*1.14);margin:calc(var(--fh)*-.57) 0 0 calc(var(--fh)*-.57);border-radius:50%;pointer-events:none;' +
        'background:radial-gradient(circle,color-mix(in srgb,var(--acc) 30%,transparent) 0%,rgba(0,0,0,0) 62%);opacity:0;' +
        'transition:transform 1.5s cubic-bezier(.4,0,.2,1),opacity .8s}',
      '.dcs-frame.dcs-dark .dcs-key{background:radial-gradient(circle,color-mix(in srgb,var(--acc) 42%,transparent) 0%,rgba(0,0,0,0) 62%)}',
      '.dcs-stage.bg-accent .dcs-key{background:radial-gradient(circle,rgba(255,255,255,.3) 0%,rgba(255,255,255,0) 62%)}',
      '.dcs-stage.follow .dcs-key.on{opacity:1}',
      // Slate: the show's title card while nobody is on stage
      '.dcs-slate{position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;gap:calc(var(--fh)*.022);text-align:center;color:#141a2c;pointer-events:none;padding:0 6%}',
      '.dcs-stage.is-empty .dcs-slate{display:flex}',
      '.dcs-frame.dcs-dark .dcs-slate{color:#fff}',
      '.dcs-stage.bg-image .dcs-slate{text-shadow:0 2px 12px rgba(0,0,0,.45)}',
      '.dcs-slate .lg{width:calc(var(--fh)*.156);height:calc(var(--fh)*.156);border-radius:25%;background:var(--acc) center/78% no-repeat;color:#fff;display:flex;align-items:center;justify-content:center;' +
        'font-weight:800;font-size:calc(var(--fh)*.066);box-shadow:0 calc(var(--fh)*.022) calc(var(--fh)*.05) color-mix(in srgb,var(--acc) 35%,transparent)}',
      '.dcs-slate .lg.img{background-color:#fff}',
      '.dcs-slate .sn{margin-top:calc(var(--fh)*.01);font-size:calc(var(--fh)*.078);font-weight:800;letter-spacing:.06em;text-transform:uppercase;line-height:1.1;max-width:100%;overflow-wrap:anywhere}',
      '.dcs-slate .bar{width:calc(var(--fh)*.09);height:calc(var(--fh)*.0055);border-radius:99px;background:var(--acc)}',
      '.dcs-slate .et{font-size:calc(var(--fh)*.033);opacity:.85;max-width:100%}',
      '.dcs-slate .soon{margin-top:calc(var(--fh)*.012);display:flex;align-items:center;gap:calc(var(--fh)*.014);padding:calc(var(--fh)*.012) calc(var(--fh)*.028);border-radius:999px;' +
        'background:#141a2c;color:#fff;font-size:calc(var(--fh)*.021);font-weight:700;letter-spacing:.14em;text-transform:uppercase;text-shadow:none}',
      '.dcs-frame.dcs-dark .dcs-slate .soon{background:rgba(255,255,255,.14);box-shadow:inset 0 0 0 1px rgba(255,255,255,.25)}',
      '.dcs-slate .soon i{width:calc(var(--fh)*.0125);height:calc(var(--fh)*.0125);border-radius:50%;background:var(--acc)}',
      // Empty stage = the show's own set and graphics, with just a quiet "Starting soon".
      // The logo / name / episode stay in the markup (and the brand kit) but aren't shown.
      '.dcs-slate .lg,.dcs-slate .sn,.dcs-slate .bar,.dcs-slate .et{display:none!important}',
      '.dcs-slate .soon{margin:0;background:transparent;color:rgba(20,26,44,.55);box-shadow:inset 0 0 0 max(1px,calc(var(--fh)*.0015)) rgba(20,26,44,.16);font-size:calc(var(--fh)*.019);font-weight:600}',
      '.dcs-frame.dcs-dark .dcs-slate .soon,.dcs-stage.bg-image .dcs-slate .soon{background:transparent;color:rgba(255,255,255,.62);box-shadow:inset 0 0 0 max(1px,calc(var(--fh)*.0015)) rgba(255,255,255,.22)}',
      '.dcs-slate .soon i{animation:dcs-soon 2.4s ease-in-out infinite}',
      '@keyframes dcs-soon{0%,100%{opacity:1}50%{opacity:.35}}',
      // Header: accent with a slight shade towards the bottom
      '.dcs-hdr{flex:none;display:flex;align-items:center;gap:calc(var(--fh)*.025);padding:0 calc(var(--fh)*.039);overflow:hidden;color:#fff;' +
        'background:linear-gradient(180deg,var(--acc) 0%,color-mix(in srgb,var(--acc) 80%,#000) 100%);box-shadow:inset 0 calc(var(--fh)*-.003) 0 rgba(255,255,255,.16)}',
      '.dcs-logo{height:64%;aspect-ratio:1;flex:none;border-radius:26%;background:#fff center/80% no-repeat;color:var(--acc);' +
        'display:flex;align-items:center;justify-content:center;font-weight:800;font-size:calc(var(--fh)*.031);box-shadow:0 calc(var(--fh)*.003) calc(var(--fh)*.011) rgba(0,0,0,.2)}',
      '.dcs-sn{font-weight:800;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap;font-size:calc(var(--fh)*.039)}',
      '.dcs-et{min-width:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500;font-size:calc(var(--fh)*.026)}',
      '.dcs-hdr.has-sn .dcs-et{padding-left:calc(var(--fh)*.025);border-left:max(1px,calc(var(--fh)*.003)) solid rgba(255,255,255,.4)}',
      '.dcs-rec{flex:none;display:flex;align-items:center;gap:calc(var(--fh)*.011);font-weight:700;letter-spacing:.1em;font-size:calc(var(--fh)*.0195);' +
        'padding:calc(var(--fh)*.008) calc(var(--fh)*.018);border-radius:999px;background:rgba(0,0,0,.24);box-shadow:inset 0 0 0 1px rgba(255,255,255,.28)}',
      '.dcs-rec i{width:calc(var(--fh)*.014);height:calc(var(--fh)*.014);border-radius:50%;background:#ff5a5f;box-shadow:0 0 0 calc(var(--fh)*.004) rgba(255,90,95,.3)}',
      // Footer: three styles
      '.dcs-ftr{flex:none;display:flex;align-items:stretch;overflow:hidden}',
      '.dcs-tick{flex:1;min-width:0;display:flex;align-items:center;padding:0 calc(var(--fh)*.033);overflow:hidden;white-space:nowrap;font-size:calc(var(--fh)*.025);' +
        '-webkit-mask-image:linear-gradient(90deg,transparent,#000 3%,#000 97%,transparent);mask-image:linear-gradient(90deg,transparent,#000 3%,#000 97%,transparent)}',
      '.dcs-tick span{display:inline-block;padding-left:100%;animation:dcs-tick 24s linear infinite}',
      '.dcs-tick span i{display:inline-block;vertical-align:middle;width:calc(var(--fh)*.0097);height:calc(var(--fh)*.0097);margin:0 calc(var(--fh)*.025);border-radius:50%;background:var(--acc)}',
      '@keyframes dcs-tick{to{transform:translateX(-100%)}}',
      '.dcs-soc{flex:none;display:flex;align-items:center;white-space:nowrap;font-weight:700;font-size:calc(var(--fh)*.0236)}',
      '.dcs-ftr.st-block{background:color-mix(in srgb,var(--acc) 22%,#0d1020);color:#f3f4f8}',
      '.dcs-ftr.st-block .dcs-soc{order:-1;background:var(--acc);color:#fff;padding:0 calc(var(--fh)*.061) 0 calc(var(--fh)*.039);' +
        'clip-path:polygon(0 0,100% 0,calc(100% - var(--fh)*.03) 100%,0 100%)}',
      '.dcs-ftr.st-accent{background:linear-gradient(180deg,var(--acc),color-mix(in srgb,var(--acc) 80%,#000));color:#fff;box-shadow:inset 0 calc(var(--fh)*.003) 0 rgba(255,255,255,.16)}',
      '.dcs-ftr.st-accent .dcs-tick span i{background:rgba(255,255,255,.6)}',
      '.dcs-ftr.st-accent .dcs-soc{order:2;align-self:center;margin-right:calc(var(--fh)*.028);padding:calc(var(--fh)*.008) calc(var(--fh)*.02);border-radius:999px;background:rgba(0,0,0,.24)}',
      '.dcs-ftr.st-light{background:#fff;color:#212529;box-shadow:inset 0 calc(var(--fh)*.004) 0 var(--acc)}',
      '.dcs-ftr.st-light .dcs-soc{order:2;padding-right:calc(var(--fh)*.039);color:color-mix(in srgb,var(--acc) 70%,#000)}',
      '.dcs-flogo{position:absolute;top:calc(var(--fh)*.035);right:calc(var(--fh)*.035);z-index:4;height:calc(var(--fh)*.11);aspect-ratio:1;' +
        'background:center/contain no-repeat;pointer-events:none;filter:drop-shadow(0 calc(var(--fh)*.004) calc(var(--fh)*.012) rgba(0,0,0,.35))}',
      '.dcs-flogo.tl{right:auto;left:calc(var(--fh)*.035)}',
      '.dcs-ovl{position:absolute;inset:0;pointer-events:none;background:center/100% 100% no-repeat;z-index:3}',
      // Name banner: angled accent block with a darker edge, title on white
      '.dcs-l3{position:absolute;left:calc(var(--fh)*.039);bottom:calc(var(--fh)*.042);z-index:4;display:flex;flex-direction:column;align-items:flex-start;' +
        'filter:drop-shadow(0 calc(var(--fh)*.008) calc(var(--fh)*.02) rgba(20,26,44,.25));' +
        'transform:translateX(calc(-100% - var(--fh)*.1));visibility:hidden;transition:transform .45s cubic-bezier(.2,.8,.2,1),visibility 0s linear .45s;pointer-events:none}',
      '.dcs-l3.show{transform:none;visibility:visible;transition:transform .45s cubic-bezier(.2,.8,.2,1),visibility 0s}',
      '.dcs-l3 .n{background:var(--acc);color:#fff;font-weight:800;font-size:calc(var(--fh)*.036);border-left:calc(var(--fh)*.008) solid color-mix(in srgb,var(--acc) 80%,#000);' +
        'padding:calc(var(--fh)*.01) calc(var(--fh)*.061) calc(var(--fh)*.01) calc(var(--fh)*.025);clip-path:polygon(0 0,100% 0,calc(100% - var(--fh)*.028) 100%,0 100%)}',
      '.dcs-l3 .r{background:#fff;color:#141a2c;font-weight:600;font-size:calc(var(--fh)*.022);padding:calc(var(--fh)*.007) calc(var(--fh)*.033)}',
      // Ticker size (Graphics card) and pause
      '.dcs-tick{font-size:calc(var(--fh)*.025*var(--tk,1))}',
      '.dcs-gfx-paused .dcs-tick span{animation-play-state:paused}',
      '.dcs-gfx-paused .dcs-soc{visibility:hidden}',
      // Animated: no bands, the stage fills the frame, pieces float over its edges
      '.dcs-frame.dcs-anim>.dcs-hdr,.dcs-frame.dcs-anim>.dcs-ftr{display:none!important}',
      '.dcs-frame.dcs-anim .dcs-flogo{display:none!important}',
      '.dcs-gfx{display:none;position:absolute;inset:0;z-index:4;pointer-events:none;overflow:hidden}',
      '.dcs-frame.dcs-anim>.dcs-gfx{display:block}',
      '.dcs-gfx .g-id{position:absolute;left:calc(var(--fh)*.039);top:calc(var(--fh)*.033);height:calc(var(--fh)*.078);display:flex;align-items:center;filter:drop-shadow(0 calc(var(--fh)*.008) calc(var(--fh)*.022) rgba(20,26,44,.25))}',
      '.dcs-gfx .g-logo{position:relative;z-index:2;width:calc(var(--fh)*.078);height:calc(var(--fh)*.078);flex:none;border-radius:25%;background:var(--acc) center/78% no-repeat;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:calc(var(--fh)*.03)}',
      '.dcs-gfx .g-logo.img{background-color:#fff}',
      '.dcs-gfx .g-pill{height:calc(var(--fh)*.061);display:flex;align-items:stretch;overflow:hidden;margin-left:calc(var(--fh)*-.014);border-radius:0 calc(var(--fh)*.017) calc(var(--fh)*.017) 0;max-width:0;transition:max-width .7s cubic-bezier(.2,.8,.2,1)}',
      '.dcs-gfx.on-ident .g-pill{max-width:calc(var(--fh)*1.4)}',
      '.dcs-gfx .g-sn{display:flex;align-items:center;padding:0 calc(var(--fh)*.025) 0 calc(var(--fh)*.033);background:var(--acc);color:#fff;font-weight:800;font-size:calc(var(--fh)*.028);letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}',
      '.dcs-gfx .g-et{display:flex;align-items:center;padding:0 calc(var(--fh)*.025);background:#fff;color:#141a2c;font-size:calc(var(--fh)*.022);font-weight:500;white-space:nowrap}',
      '.dcs-gfx .g-tick{position:absolute;left:calc(var(--fh)*.039);right:calc(var(--fh)*.039);bottom:calc(var(--fh)*.033);height:calc(var(--fh)*.067*var(--tk,1));display:flex;align-items:stretch;border-radius:calc(var(--fh)*.017);overflow:hidden;' +
        'background:color-mix(in srgb,var(--acc) 22%,#0d1020);color:#f3f4f8;box-shadow:0 calc(var(--fh)*.014) calc(var(--fh)*.033) rgba(0,0,0,.25);transform:translateY(calc(100% + var(--fh)*.06));opacity:0;transition:transform .6s cubic-bezier(.2,.8,.2,1),opacity .4s}',
      '.dcs-gfx.on-ticker .g-tick{transform:none;opacity:1}',
      '.dcs-gfx .g-tlogo{flex:none;display:flex;align-items:center;padding:0 calc(var(--fh)*.022);background:var(--acc);color:#fff;font-size:calc(var(--fh)*.017);font-weight:800;letter-spacing:.1em}',
      '.dcs-gfx .g-tlogo:empty{display:none}',
      '.dcs-gfx .g-tv{flex:1;min-width:0;overflow:hidden;display:flex;align-items:center}',
      '.dcs-gfx .g-tv span{display:inline-block;white-space:nowrap;font-size:calc(var(--fh)*.025*var(--tk,1));transform:translateX(var(--gcw,100vw))}',
      '@keyframes dcsGfxTick{from{transform:translateX(var(--gcw,100vw))}to{transform:translateX(-100%)}}',
      '.dcs-gfx .g-soc{position:absolute;right:calc(var(--fh)*.039);bottom:calc(var(--fh)*.033);height:calc(var(--fh)*.067);display:flex;align-items:center;padding:0 calc(var(--fh)*.025);border-radius:999px;background:var(--acc);color:#fff;font-size:calc(var(--fh)*.024);font-weight:700;' +
        'box-shadow:0 calc(var(--fh)*.014) calc(var(--fh)*.033) rgba(0,0,0,.25);transform:translateX(calc(100% + var(--fh)*.08));transition:transform .6s cubic-bezier(.2,.8,.2,1)}',
      '.dcs-gfx.on-social .g-soc{transform:none}',
      '.dcs-frame.dcs-anim .dcs-l3{z-index:5}',
      '@media (prefers-reduced-motion:reduce){.dcs-tick span{animation:none;padding-left:0}.dcs-l3,.dcs-key,.dcs-set{transition:none}' +
        '.dcs-gfx .g-pill,.dcs-gfx .g-tick,.dcs-gfx .g-soc{transition:opacity .4s}.dcs-gfx .g-tick,.dcs-gfx .g-soc{transform:none;opacity:0}.dcs-gfx.on-ticker .g-tick,.dcs-gfx.on-social .g-soc{opacity:1}}'
    ].join('\n');
    document.head.appendChild(st);
  }

  // ── Image compression (browser-side) ─────────────────────────────────────────
  // logo: up to 512 px, keeps transparency · background: up to 1920 px JPEG ·
  // overlay: 1920×1080, keeps transparency. Each ends up under ~450 KB.
  async function _brandCompress(file, kind) {
    var url = URL.createObjectURL(file);
    try {
      var img = await new Promise((res, rej) => { var i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      var maxW = kind === 'logo' ? 512 : 1920, maxH = kind === 'logo' ? 512 : 1080;
      var w = img.naturalWidth, h = img.naturalHeight;
      if (kind === 'overlay') { w = 1920; h = 1080; }
      else { var s = Math.min(1, maxW / w, maxH / h); w = Math.round(w * s); h = Math.round(h * s); }
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      var type = kind === 'background' ? 'image/jpeg' : 'image/webp';
      for (var q = 0.88; q >= 0.4; q -= 0.12) {
        var data = c.toDataURL(type, q);
        if (data.length * 0.75 <= BRAND_IMAGE_MAX) return data;
      }
      throw new Error('too-large');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Does this image have see-through areas? An overlay without any would cover the
  // whole stage. Checked on a small copy: at least 2% of pixels clearly transparent.
  async function _brandHasTransparency(file) {
    if (/jpe?g$/i.test(file.type || '') || /\.jpe?g$/i.test(file.name || '')) return false;
    var url = URL.createObjectURL(file);
    try {
      var img = await new Promise((res, rej) => { var i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      var sc = Math.min(1, 256 / Math.max(img.naturalWidth, img.naturalHeight));
      var w = Math.max(1, Math.round(img.naturalWidth * sc)), h = Math.max(1, Math.round(img.naturalHeight * sc));
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, w, h);
      var d = x.getImageData(0, 0, w, h).data, clear = 0;
      for (var i = 3; i < d.length; i += 4) if (d[i] < 200) clear++;
      return clear / (w * h) >= 0.02;
    } catch (_) {
      return true;   // can't tell — don't get in the way
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ── Editor ───────────────────────────────────────────────────────────────────
  function _dotconfBuildBrandKitButton(orchestrator) {
    if (!orchestrator || !_dotconfCanRun(orchestrator)) return null;
    if (!_dotconfIsShow(_getCurrentDotConf(orchestrator))) return null;
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = '🎨 Brand kit';
    b.style.cssText = 'background:none;border:1px solid #b2bec3;border-radius:12px;padding:3px 10px;font-size:12px;color:#636e72;cursor:pointer;font-weight:600;';
    b.onmouseenter = () => { b.style.borderColor = '#7c5cff'; b.style.color = '#7c5cff'; };
    b.onmouseleave = () => { b.style.borderColor = '#b2bec3'; b.style.color = '#636e72'; };
    b.onclick = e => { e.stopPropagation(); _dotconfOpenBrandKit(orchestrator); };
    return b;
  }

  async function _dotconfOpenBrandKit(orchestrator, opts) {
    opts = opts || {};
    var conf = _getCurrentDotConf(orchestrator);
    if (!conf) return;
    var before = _brandEffective(conf);   // to tell, after saving, what changed on air
    await _dotconfLoadBrand(orchestrator, true);
    _brandEnsureStyle();
    document.getElementById('dotconf-brand-editor')?.remove();

    var scope = _brand.episode ? 'episode' : 'channel';
    var kit = draftFor(scope);
    function draftFor(sc) {
      var base = sc === 'episode' && _brand.episode ? _brand.episode : (_brand.channel || {});
      var k = _brandMerge(BRAND_DEFAULT, base);
      k.episodeTitle = sc === 'episode' ? ((_brand.episode && _brand.episode.episodeTitle) || '') : '';
      return k;
    }

    var ov = document.createElement('div');
    ov.id = 'dotconf-brand-editor';
    ov.style.cssText = 'position:fixed;inset:0;z-index:2100;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;';
    var css = 'width:100%;box-sizing:border-box;padding:7px 10px;border:1px solid #dfe6e9;border-radius:8px;font-size:13px;';
    var btn = 'border:1px solid #b2bec3;background:#fff;color:#2d3436;border-radius:8px;padding:7px 12px;font-size:12px;font-weight:600;cursor:pointer;';
    ov.innerHTML =
      '<div role="dialog" aria-label="Brand kit" style="background:#fff;border-radius:14px;width:100%;max-width:980px;max-height:92vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.35);overflow:hidden;color:#2d3436;">' +
        '<div style="display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid #eee;flex-wrap:wrap;">' +
          '<div style="font-size:16px;font-weight:700;margin-right:auto;">Brand kit</div>' +
          '<div class="scope" role="group" aria-label="Applies to" style="display:inline-flex;padding:2px;border-radius:9px;background:#f1f3f5;">' +
            '<button type="button" data-v="channel" style="border:none;border-radius:7px;padding:6px 12px;font-size:12px;font-weight:600;cursor:pointer;">Channel default</button>' +
            '<button type="button" data-v="episode" style="border:none;border-radius:7px;padding:6px 12px;font-size:12px;font-weight:600;cursor:pointer;">This episode only</button>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;gap:18px;padding:16px 20px;overflow:auto;flex-wrap:wrap;">' +
          '<div class="form" style="flex:1 1 300px;min-width:0;display:flex;flex-direction:column;gap:12px;font-size:12px;"></div>' +
          '<div style="flex:1.4 1 420px;min-width:0;display:flex;flex-direction:column;gap:6px;position:sticky;top:0;align-self:flex-start;">' +
            '<div class="pv dcs-frame" style="width:100%;aspect-ratio:16/9;position:relative;overflow:hidden;border-radius:6px;box-shadow:0 0 0 1px #dfe6e9;">' +
              '<div class="dcs-stage"><div class="pv-tiles" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:4%;padding:0 8%;"></div></div>' +
            '</div>' +
            '<div class="note" style="font-size:11px;color:#868e96;"></div>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end;align-items:center;padding:12px 20px;border-top:1px solid #eee;flex-wrap:wrap;">' +
          '<div class="err" role="alert" style="margin-right:auto;color:#e03131;font-size:12px;"></div>' +
          '<button type="button" class="reset" style="' + btn + '">Use channel default</button>' +
          '<button type="button" class="cancel" style="' + btn + '">Close</button>' +
          '<button type="button" class="save" style="' + btn + 'background:#4c6ef5;border-color:#4c6ef5;color:#fff;">Save</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(ov);

    var pv = ov.querySelector('.pv'), form = ov.querySelector('.form'), err = ov.querySelector('.err');
    // Sample people in the preview
    ['#3b5bdb', '#2f9e44'].forEach(c => {
      var t = document.createElement('div');
      t.style.cssText = 'flex:1;aspect-ratio:16/9;border-radius:6px;background:' + c + ';opacity:.85;';
      ov.querySelector('.pv-tiles').appendChild(t);
    });
    new ResizeObserver(() => pv.style.setProperty('--fh', pv.clientHeight + 'px')).observe(pv);

    function field(label, el) {
      var w = document.createElement('label');
      w.style.cssText = 'display:flex;flex-direction:column;gap:5px;color:#636e72;';
      var s = document.createElement('span'); s.textContent = label;
      w.append(s, el);
      form.appendChild(w);
      return el;
    }
    function text(val, ph, max) { var i = document.createElement('input'); i.type = 'text'; i.value = val || ''; i.placeholder = ph || ''; i.maxLength = max || 120; i.style.cssText = css; return i; }
    function toggle(label, on, onChange) {
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;color:#636e72;';
      var s = document.createElement('span'); s.textContent = label;
      var b = document.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'switch'); b.setAttribute('aria-label', label);
      var paint = v => { b.setAttribute('aria-checked', v ? 'true' : 'false'); b.style.background = v ? '#20c997' : '#ced4da'; b.firstChild.style.transform = v ? 'translateX(14px)' : 'none'; };
      b.style.cssText = 'border:none;width:34px;height:20px;border-radius:999px;position:relative;cursor:pointer;flex:none;padding:0;';
      b.innerHTML = '<span style="position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .2s;"></span>';
      paint(on);
      b.onclick = () => { var v = b.getAttribute('aria-checked') !== 'true'; paint(v); onChange(v); };
      row.append(s, b); form.appendChild(row);
      return b;
    }
    function image(label, key, kind, hint) {
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;flex-direction:column;gap:5px;color:#636e72;';
      row.innerHTML = '<span></span><div style="display:flex;align-items:center;gap:8px;">' +
        '<div class="pvw" style="width:48px;height:30px;border-radius:6px;border:1px solid #dfe6e9;background:#f8f9fa center/contain no-repeat;flex:none;"></div>' +
        '<label style="' + btn + 'display:inline-block;">Upload<input type="file" accept="image/*" style="position:absolute;width:1px;height:1px;opacity:0;"></label>' +
        '<button type="button" class="rm" style="border:none;background:none;color:#868e96;font-size:12px;cursor:pointer;">Remove</button></div>' +
        (hint ? '<span class="hint" style="font-size:11px;color:#868e96;"></span>' : '') +
        '<div class="warn" role="alert" hidden style="font-size:12px;color:#7a4b00;background:#fff8db;border:1px solid #ffe066;border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:8px;">' +
          '<span>This image has no transparent areas, so as an overlay it would cover the whole stage.</span>' +
          '<span style="display:flex;gap:8px;flex-wrap:wrap;"><button type="button" class="asbg" style="' + btn + '">Use as background instead</button>' +
          '<button type="button" class="anyway" style="border:none;background:none;color:#7a4b00;font-size:12px;text-decoration:underline;cursor:pointer;">Use as overlay anyway</button>' +
          '<button type="button" class="cancel" style="border:none;background:none;color:#7a4b00;font-size:12px;text-decoration:underline;cursor:pointer;">Cancel</button></span></div>';
      row.querySelector('span').textContent = label;
      if (hint) row.querySelector('.hint').textContent = hint;
      var pvw = row.querySelector('.pvw'), rm = row.querySelector('.rm'), input = row.querySelector('input');
      var warn = row.querySelector('.warn');
      warn.style.display = 'none';
      var pending = null;
      var hideWarn = () => { pending = null; warn.hidden = true; warn.style.display = 'none'; };
      var paint = () => { pvw.style.backgroundImage = kit[key] ? 'url(' + kit[key] + ')' : ''; rm.hidden = !kit[key]; };
      paint();
      input.onchange = async () => {
        var f = input.files[0]; input.value = '';
        if (!f) return;
        err.textContent = '';
        hideWarn();
        if (key === 'overlay' && !(await _brandHasTransparency(f))) {
          pending = f; warn.hidden = false; warn.style.display = 'flex';
          return;
        }
        try { kit[key] = await _brandCompress(f, kind); if (key === 'bgImage') { kit.stageBg = 'image'; paintBg(); } paint(); syncCorner(); render(); }
        catch (e) { err.textContent = e.message === 'too-large' ? 'That image is too detailed to store — try a simpler or smaller one.' : 'Could not read that image.'; }
      };
      warn.querySelector('.cancel').onclick = hideWarn;
      warn.querySelector('.anyway').onclick = async () => {
        var f = pending; hideWarn(); if (!f) return;
        try { kit.overlay = await _brandCompress(f, 'overlay'); paint(); render(); }
        catch (e) { err.textContent = e.message === 'too-large' ? 'That image is too detailed to store — try a simpler or smaller one.' : 'Could not read that image.'; }
      };
      warn.querySelector('.asbg').onclick = async () => {
        var f = pending; hideWarn(); if (!f) return;
        try { kit.bgImage = await _brandCompress(f, 'background'); kit.stageBg = 'image'; buildForm(); render(); }
        catch (e) { err.textContent = e.message === 'too-large' ? 'That image is too detailed to store — try a simpler or smaller one.' : 'Could not read that image.'; }
      };
      rm.onclick = () => { kit[key] = null; if (key === 'bgImage' && kit.stageBg === 'image') { kit.stageBg = 'light'; paintBg(); } paint(); syncCorner(); render(); };
      form.appendChild(row);
    }
    var paintBg = () => {};
    var syncCorner = () => {};

    // Band height slider: all the way left (0) removes the band.
    function slider(label, key, max, val) {
      var row = document.createElement('label');
      row.style.cssText = 'display:flex;flex-direction:column;gap:5px;color:#636e72;';
      row.innerHTML = '<span style="display:flex;justify-content:space-between;"><span></span><b style="font-weight:600;color:#2d3436;"></b></span>';
      row.querySelector('span span').textContent = label;
      var out = row.querySelector('b');
      var r = document.createElement('input');
      r.type = 'range'; r.min = 0; r.max = max; r.step = 0.5; r.value = val; r.style.width = '100%';
      r.setAttribute('aria-label', label);
      var paint = () => { out.textContent = +r.value < 3 ? 'Off' : Math.round(+r.value * 10.8) + ' px'; };
      r.oninput = () => {
        var v = +r.value;
        kit[key] = Object.assign({}, kit[key], { height: v < 3 ? 0 : v });
        delete kit[key].on;
        paint(); syncCorner(); render();
      };
      paint();
      row.appendChild(r);
      form.appendChild(row);
    }

    function buildForm() {
      form.innerHTML = '';
      var sn = field('Show name', text(kit.showName, conf.name || 'e.g. The Late Shift', 60));
      sn.oninput = () => { kit.showName = sn.value; render(); };
      if (scope === 'episode') {
        var et = field('Episode title', text(kit.episodeTitle, 'Optional — e.g. Ep. 12: Rebuilding the studio', 120));
        et.oninput = () => { kit.episodeTitle = et.value; render(); };
      }
      image('Logo', 'logo', 'logo', '');
      // Logo corner — only matters when there's no header to hold the logo
      var cornerSeg = document.createElement('div');
      cornerSeg.style.cssText = 'display:inline-flex;padding:2px;border-radius:8px;background:#f1f3f5;align-self:flex-start;';
      [['tl', 'Top left'], ['tr', 'Top right']].forEach(([v, l]) => {
        var b = document.createElement('button');
        b.type = 'button'; b.textContent = l; b.dataset.v = v;
        b.style.cssText = 'border:none;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;';
        b.onclick = () => { kit.logoCorner = v; paintCorner(); render(); };
        cornerSeg.appendChild(b);
      });
      var paintCorner = () => cornerSeg.querySelectorAll('button').forEach(b => {
        var on = b.dataset.v === (kit.logoCorner || 'tr');
        b.style.background = on ? '#fff' : 'transparent'; b.style.boxShadow = on ? '0 1px 2px rgba(0,0,0,.15)' : 'none';
      });
      paintCorner();
      var cornerRow = field('Logo over the video (no header)', cornerSeg).parentNode;
      syncCorner = () => { cornerRow.style.display = kit.logo && _brandHeaderPct(kit) === 0 ? 'flex' : 'none'; };
      syncCorner();
      // Accent colour
      var sw = document.createElement('div');
      sw.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
      BRAND_COLORS.forEach(c => {
        var b = document.createElement('button');
        b.type = 'button'; b.setAttribute('aria-label', 'Accent colour ' + c);
        b.style.cssText = 'width:24px;height:24px;border-radius:50%;border:none;cursor:pointer;background:' + c + ';box-shadow:0 0 0 2px #fff,0 0 0 4px ' + (kit.accent === c ? '#2d3436' : 'transparent') + ';';
        b.onclick = () => { kit.accent = c; buildForm(); render(); };
        sw.appendChild(b);
      });
      field('Accent colour', sw);
      // Stage background
      var bgSeg = document.createElement('div');
      bgSeg.style.cssText = 'display:inline-flex;padding:2px;border-radius:8px;background:#f1f3f5;align-self:flex-start;';
      [['light', 'Light'], ['dark', 'Dark'], ['accent', 'Accent'], ['image', 'Image']].forEach(([v, l]) => {
        var b = document.createElement('button');
        b.type = 'button'; b.textContent = l; b.dataset.v = v;
        b.style.cssText = 'border:none;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;';
        b.onclick = () => { if (v === 'image' && !kit.bgImage) { err.textContent = 'Upload a background image first.'; return; } kit.stageBg = v; paintBg(); render(); };
        bgSeg.appendChild(b);
      });
      paintBg = () => bgSeg.querySelectorAll('button').forEach(b => {
        var on = b.dataset.v === kit.stageBg;
        b.style.background = on ? '#fff' : 'transparent'; b.style.boxShadow = on ? '0 1px 2px rgba(0,0,0,.15)' : 'none';
      });
      paintBg();
      field('Stage background', bgSeg);
      image('Background image', 'bgImage', 'background', '');
      image('Frame overlay', 'overlay', 'overlay', 'Goes on top of everything, videos included. Use a PNG with a transparent background — e.g. a border, a corner logo or a sponsor badge. For a picture behind people, use Background image.');
      graphicsSection();
      var tk = field('Footer ticker', text(kit.footer.ticker, 'Scrolling text — separate messages with · or |', 300));
      tk.oninput = () => { kit.footer.ticker = tk.value; render(); };
      var so = field('Social handle', text(kit.footer.social, '@yourchannel', 60));
      so.oninput = () => { kit.footer.social = so.value; render(); };
      toggle('Name banner when someone comes on stage', kit.lowerThirds !== false, v => { kit.lowerThirds = v; render(); if (v) _brandLowerThird(pv, 'Joe Blow', 'Governor General'); });
    }

    // ── Graphics: style, then the choices that go with it ──
    function seg(options, cur, onPick, label) {
      var sg = document.createElement('div');
      sg.setAttribute('role', 'radiogroup'); sg.setAttribute('aria-label', label);
      sg.style.cssText = 'display:inline-flex;padding:2px;border-radius:8px;background:#f1f3f5;align-self:flex-start;';
      options.forEach(([v, l, aria]) => {
        var b = document.createElement('button');
        b.type = 'button'; b.textContent = l; b.setAttribute('role', 'radio');
        if (aria) b.setAttribute('aria-label', aria);
        var on = v === cur;
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.style.cssText = 'border:none;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;' +
          (on ? 'background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.15);color:#2d3436;' : 'background:transparent;color:#636e72;');
        b.onclick = () => onPick(v);
        sg.appendChild(b);
      });
      return sg;
    }
    function graphicsSection() {
      var g = kit.graphics = Object.assign({ style: 'bands', pace: 'calm', tickerSize: 'm' }, kit.graphics);
      var h = document.createElement('div');
      h.id = 'dotconf-bk-graphics';
      h.style.cssText = 'margin-top:6px;padding-top:12px;border-top:1px solid #eee;font-size:13px;font-weight:700;color:#2d3436;';
      h.textContent = 'Graphics';
      form.appendChild(h);
      var redo = () => { buildForm(); render(); document.getElementById('dotconf-bk-graphics')?.scrollIntoView({ block: 'nearest' }); };
      field('Style', seg([['bands', 'Static bands'], ['anim', 'Animated']], g.style, v => { g.style = v; redo(); }, 'Style'));
      var hint = document.createElement('span');
      hint.style.cssText = 'font-size:11px;color:#868e96;margin-top:-6px;';
      hint.textContent = g.style === 'anim'
        ? 'The stage fills the frame; the logo stays, and the show name, ticker and handle come and go by themselves.'
        : 'A header and a footer stay on screen the whole show.';
      form.appendChild(hint);
      if (g.style === 'anim') {
        field('Pace', seg([['calm', 'Calm'], ['lively', 'Lively']], g.pace, v => { g.pace = v; redo(); }, 'Pace'));
      } else {
        // Footer style as small pictures: easier to tell apart than three words.
        var row = document.createElement('div');
        row.setAttribute('role', 'radiogroup'); row.setAttribute('aria-label', 'Footer style');
        row.style.cssText = 'display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;';
        var acc = kit.accent || BRAND_DEFAULT.accent;
        var cur = kit.footer.style === 'accent' || kit.footer.style === 'light' ? kit.footer.style : 'block';
        [['block', 'Brand block'], ['accent', 'Full accent'], ['light', 'Light']].forEach(([v, l]) => {
          var b = document.createElement('button');
          b.type = 'button'; b.setAttribute('role', 'radio');
          var on = v === cur;
          b.setAttribute('aria-checked', on ? 'true' : 'false');
          b.style.cssText = 'all:unset;box-sizing:border-box;cursor:pointer;display:flex;flex-direction:column;gap:5px;padding:6px;border-radius:8px;font-size:11px;font-weight:600;color:#495057;text-align:center;' +
            'border:2px solid ' + (on ? '#4c6ef5' : '#e9ecef') + ';';
          var thumb = v === 'block'
            ? '<span style="display:flex;height:18px;border-radius:3px;overflow:hidden;background:color-mix(in srgb,' + acc + ' 22%,#0d1020);"><i style="width:34%;background:' + acc + ';clip-path:polygon(0 0,100% 0,82% 100%,0 100%);"></i><i style="flex:1;margin:7px 6px;border-radius:2px;background:rgba(255,255,255,.55);"></i></span>'
            : v === 'accent'
            ? '<span style="display:flex;height:18px;border-radius:3px;overflow:hidden;background:' + acc + ';"><i style="flex:1;margin:7px 6px;border-radius:2px;background:rgba(255,255,255,.7);"></i><i style="width:22%;margin:4px 4px;border-radius:99px;background:rgba(0,0,0,.25);"></i></span>'
            : '<span style="display:flex;height:18px;border-radius:3px;overflow:hidden;background:#fff;box-shadow:inset 0 2px 0 ' + acc + ',0 0 0 1px #e9ecef;"><i style="flex:1;margin:8px 6px 6px;border-radius:2px;background:#adb5bd;"></i><i style="width:22%;margin:8px 4px 6px;border-radius:2px;background:' + acc + ';"></i></span>';
          b.innerHTML = thumb + '<span></span>';
          b.lastChild.textContent = l;
          b.onclick = () => { kit.footer = Object.assign({}, kit.footer, { style: v }); redo(); };
          row.appendChild(b);
        });
        field('Footer style', row);
        slider('Header height', 'header', 18, _brandHeaderPct(kit));
        slider('Footer height', 'footer', 12, _brandFooterPct(kit));
      }
      field('Ticker text size', seg([['s', 'A−', 'Smaller'], ['m', 'A', 'Normal'], ['l', 'A+', 'Bigger']], g.tickerSize, v => { g.tickerSize = v; redo(); }, 'Ticker text size'));
    }

    // The preview plays a short loop of the animated pieces, so the style can be judged here.
    var demoTimer = null;
    function render() {
      _brandApply(pv, Object.assign({}, kit, { fallbackName: conf.name || '' }));
      var anim = kit.graphics && kit.graphics.style === 'anim';
      clearInterval(demoTimer); demoTimer = null;
      var box = pv.querySelector('.dcs-gfx');
      if (!box) return;
      box.classList.remove('on-ident', 'on-ticker', 'on-social');
      if (!anim) return;
      var t0 = Date.now(), step = () => {
        var c = ((Date.now() - t0) / 1000) % (kit.graphics.pace === 'lively' ? 12 : 16);
        var tick = c >= 4 && c < 10;
        box.classList.toggle('on-ident', c < 3.2);
        box.classList.toggle('on-social', c >= 10.6 && c < 14);
        if (tick !== box.classList.contains('on-ticker')) {
          box.classList.toggle('on-ticker', tick);
          var tv = box.querySelector('.g-tv span');
          if (tick && tv) { tv.style.setProperty('--gcw', box.querySelector('.g-tv').clientWidth + 'px'); tv.style.animation = 'none'; void tv.offsetWidth; tv.style.animation = 'dcsGfxTick 5.5s linear 0.3s 1 both'; }
        }
      };
      step(); demoTimer = setInterval(step, 250);
    }

    function paintScope() {
      ov.querySelectorAll('.scope button').forEach(b => {
        var on = b.dataset.v === scope;
        b.style.background = on ? '#fff' : 'transparent'; b.style.color = on ? '#2d3436' : '#868e96';
        b.style.boxShadow = on ? '0 1px 2px rgba(0,0,0,.15)' : 'none';
      });
      ov.querySelector('.note').textContent = scope === 'channel'
        ? 'Used by every show on this channel' + (_brand.episode ? ' — except this episode, which has its own copy.' : '.')
        : 'Only this episode. The channel default stays as it is.';
      ov.querySelector('.reset').hidden = !(scope === 'episode' && _brand.episode);
    }

    ov.querySelectorAll('.scope button').forEach(b => b.onclick = () => {
      scope = b.dataset.v; kit = draftFor(scope); err.textContent = ''; paintScope(); buildForm(); render();
    });

    var close = () => { clearInterval(demoTimer); ov.remove(); };
    ov.querySelector('.cancel').onclick = close;
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    ov.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

    async function save(kitToSave) {
      var b = ov.querySelector('.save');
      b.disabled = true; b.textContent = 'Saving…'; err.textContent = '';
      try {
        await _cfApi('POST /' + conf.displayID + '/brandkit?tenantId=' + _getTenantId(orchestrator), { scope: scope, kit: kitToSave });
        await _dotconfLoadBrand(orchestrator, true);
        if (kitToSave) {
          var back = scope === 'episode' ? _brand.episode : _brand.channel;
          var NAMES = { logo: 'logo', bgImage: 'background image', overlay: 'overlay', showName: 'show name', stageBg: 'stage background' };
          var lost = !back ? ['the brand kit'] : ['logo', 'bgImage', 'overlay', 'showName', 'stageBg']
            .filter(k => (kitToSave[k] || '') !== (back[k] || ''))
            .map(k => (kitToSave[k] ? '' : 'removal of the ') + NAMES[k]);
          if (lost.length) {
            console.warn('[dotconf] brand kit saved but the server returned something else for:', lost, '— server copy:', _dotconfBrandSummary(back));
            err.textContent = 'Saved, but the server didn\'t keep the ' + lost.join(', ') + '. Check the server log for the brand kit save.';
            b.disabled = false; b.textContent = 'Save';
            return;
          }
        }
        if (typeof orchestrator.showNotification === 'function') orchestrator.showNotification('Brand kit saved.');
        // On air: a new style or pace restarts the rhythm; a changed piece comes out now.
        var after = _brandEffective(conf), ga = _brandGfx(before), gb = _brandGfx(after);
        var cue = gb.style !== 'anim' ? null
          : (ga.style !== gb.style || ga.pace !== gb.pace) ? { restart: true }
          : ((before.showName || '') !== (after.showName || '') || (before.episodeTitle || '') !== (after.episodeTitle || '')) ? { cue: 'ident' }
          : ((before.footer.ticker || '') !== (after.footer.ticker || '')) ? { cue: 'ticker' }
          : ((before.footer.social || '') !== (after.footer.social || '')) ? { cue: 'social' } : null;
        if (cue && _dotconfCanRun(orchestrator)) _dotconfSetGraphics(orchestrator, cue);
        close();
      } catch (e) {
        console.error('[dotconf] brand kit save failed:', e);
        err.textContent = /413/.test(String(e && e.message)) ? 'The images are too large together — remove one or use simpler images.' : 'Could not save — please try again.';
        b.disabled = false; b.textContent = 'Save';
      }
    }
    ov.querySelector('.save').onclick = () => {
      var out = JSON.parse(JSON.stringify(kit));
      if (scope === 'channel') delete out.episodeTitle;
      // A removed image is saved as "" rather than null: a store that merges updates
      // may skip nulls and keep the old image.
      ['logo', 'bgImage', 'overlay'].forEach(k => { if (!out[k]) out[k] = ''; });
      save(out);
    };
    ov.querySelector('.reset').onclick = () => save(null);

    paintScope();
    buildForm();
    render();
    var gs = opts.section === 'graphics' && document.getElementById('dotconf-bk-graphics');
    if (gs) { gs.scrollIntoView({ block: 'start' }); var first = form.querySelector('#dotconf-bk-graphics ~ label button'); if (first) first.focus(); else ov.querySelector('.save').focus(); }
    else ov.querySelector('.save').focus();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Install
  // ─────────────────────────────────────────────────────────────────────────────

  function install(orchestrator) {

    // The platform found an existing workspace for the email being used to create one.
    // A host / producer who arrived with a crew link: put that show into it, so it's
    // there when they open the emailed link.
    orchestrator.onExistingTenantFound = async function(email) {
      if (orchestrator.currentApp?.id !== 'conf') return;
      var pend = null;
      try { pend = JSON.parse(sessionStorage.getItem(DOTCONF_PENDING_CREW) || 'null'); } catch (_) {}
      if (!pend) return;
      await _cfApi('POST /owner/linkbyemail', { email: email, link: {
        tenantId: pend.tenantId, confDisplayID: pend.confDisplayID,
        participantDisplayID: pend.participantDisplayID, key: pend.key } });
    };

    // Fork wording: a conference is a "show" or a "call", not a "conference"
    orchestrator.forkNounFor = function(item) {
      if (orchestrator.currentApp?.id !== 'conf' || !item) return null;
      return item.mode === 'show' ? 'show' : 'call';
    };

    // ── Reload / close while in a call: ask first ────────────────────────────
    // A reload drops you out of the call (and, for a host, stops a recording).
    // Browsers show their own generic "Leave site?" dialog; the text can't be set.
    window.addEventListener('beforeunload', function(e) {
      if (!orchestrator._dotconfCallLive) return;
      e.preventDefault();
      e.returnValue = '';
      return '';
    });

    // ── Breadcrumb: hidden on a show / call page ─────────────────────────────
    // The DotConf context bar names the show and has the back link, and the
    // breadcrumb would show guests the host's account. Other pages: unchanged.
    if (typeof orchestrator.updateBreadcrumb === 'function') {
      var _originalUpdateBreadcrumb = orchestrator.updateBreadcrumb.bind(orchestrator);
      orchestrator.updateBreadcrumb = function() {
        // DotConf list of shows (depth 1) and a show (depth 2): the DotConf bar replaces it
        var hide = !!(this.currentApp && this.currentApp.id === 'conf' && this.currentPath &&
                      (this.currentPath.length === 1 || this.currentPath.length === 2));
        var el = this.breadcrumb || document.getElementById('breadcrumb');   // the app doesn't always hold a reference
        if (el) {
          el.style.display = hide ? 'none' : '';
          // Its row goes too when nothing else in it is visible (no empty band left)
          var row = el.parentElement;
          var alone = row && row !== document.body && Array.from(row.children).every(c =>
            c === el || (!c.textContent.trim() && !c.querySelector('img,svg,button,input,select,a')));
          if (alone) row.style.display = hide ? 'none' : '';
        }
        if (hide) return;
        return _originalUpdateBreadcrumb();
      };
      if (orchestrator.currentApp) { try { orchestrator.updateBreadcrumb(); } catch (_) {} }
    }

    // ── Roles (phase E) ───────────────────────────────────────────────────────
    _dotconfCaptureCrewFromUrl();
    var _originalNavigateTo = orchestrator.navigateTo.bind(orchestrator);
    orchestrator.navigateTo = function(item, entityType) {
      _ownerMemo.key = null;   // ask again on the next page
      if (this.currentApp && this.currentApp.id === 'conf' && item && item.isLink) {
        _dotconfOpenLinkedShow(this, item);   // a show I'm host / producer of, in someone else's account
        return;
      }
      return _originalNavigateTo(item, entityType);
    };
    // "+" on a show / call page opens DotConf's own Add dialog (role included);
    // its "Import CSV…" opens the platform's dialog.
    if (typeof orchestrator.openAddDialog === 'function') {
      var _originalOpenAddDialog = orchestrator.openAddDialog.bind(orchestrator);
      orchestrator.openAddDialog = function() {
        if (this.currentApp && this.currentApp.id === 'conf' && this.currentPath && this.currentPath.length === 2 &&
            _dotconfCanRun(this)) {
          var self = this, args = arguments;
          _renderDotConfInviteModal(this, { focusAdd: true, onImportCsv: () => _originalOpenAddDialog.apply(self, args) });
          return;
        }
        return _originalOpenAddDialog.apply(this, arguments);
      };
    }
    var _originalAddItem = orchestrator.addItem.bind(orchestrator);
    orchestrator.addItem = function(entityType, form) {
      if (this.currentApp && this.currentApp.id === 'conf' && entityType === 'participant' &&
          !_dotconfIsOwner(this) && _dotconfCanRun(this)) {
        return _dotconfCrewAddParticipant(this, form);
      }
      return _originalAddItem(entityType, form);
    };

    // ── Override generateDotPositions for conf depth 2 ───────────────────────
    var _originalGeneratePositions = orchestrator.generateDotPositions.bind(orchestrator);
    orchestrator.generateDotPositions = function(items, entityType, margin) {
      return _dotconfGeneratePositions(items, entityType, margin, this, _originalGeneratePositions);
    };
    
    var _originalStartPolling = orchestrator.startVersionPolling.bind(orchestrator);
    orchestrator.startVersionPolling = function() {
        if (this.currentApp &&
            this.currentApp.id === 'conf' &&
            this.currentPath.length === 2) {
            console.log('[dotconf] startVersionPolling suppressed — SSE active');
            return;
        }
        _originalStartPolling();
    };
    
    var _originalResolveDotColor = orchestrator._resolveDotColor.bind(orchestrator);
    orchestrator._resolveDotColor = function(item, entityType) {
        if (this.currentApp && 
            this.currentApp.id === 'conf' && 
            entityType === 'participant') {
            // Skip Priority 0 (metadata.displayConfig.color) for conf participants
            // so typeBehaviorMap drives the color from presenceState
            if (item && !item.presenceState) {
                item.presenceState = 'invited';
            }
            var entityConfig = this.currentApp.entityConfigs &&
                               this.currentApp.entityConfigs[entityType];
            var typeField = entityConfig && entityConfig.typeField;
            var mapName   = entityConfig && entityConfig.typeBehaviorMap;
            var behaviorMap = mapName && this.currentApp[mapName];
            var typeValue   = typeField && item[typeField];
            if (typeValue && behaviorMap && behaviorMap[typeValue] && behaviorMap[typeValue].color) {
                return behaviorMap[typeValue].color;
            }
        }
        return _originalResolveDotColor(item, entityType);
    };

    // ── Start lazy frame snapshot scheduler ──────────────────────────────────
    _initSnapshotScheduler();

    Object.assign(orchestrator, {
      // Exposed so the orchestrator's init can call preComputeScore
      preComputeScore,

      dotconfRebuildCache: (o) => _rebuildDotCache(),
      // Roles (phase E): context bar uses these
      dotconfCanRun: (o) => _dotconfCanRun(o || orchestrator),
      dotconfRenderContextBar: (o, bar, confStatus, items) => _dotconfRenderContextBar(o || orchestrator, bar, confStatus, items),
      dotconfBuildAddShowByLinkButton: (o) => _dotconfBuildAddShowByLinkButton(o || orchestrator),
      // DotConf lifecycle — called from context bar buttons (Phase 2+)
      dotconfJoin:        (o)  => _startDotConfPreview(o || orchestrator),
      dotconfLeave:       (o)  => _leaveDotConf(o || orchestrator),
      dotconfSyncAddButton: (o) => _dotconfSyncAddButton(o || orchestrator),
      dotconfEndCall:     (o)  => _dotconfConfirmEndCall(o || orchestrator),

      // Recording — called from host context bar (Phase 4)
      dotconfStartRecord: (o)  => _startRecording(o || orchestrator),
      dotconfStopRecord:  ()   => _stopRecording(),

      // SSE — opened when a user lands at dotconf depth
      dotconfOpenSSE:     (o, tenantId, confDisplayID, participantDisplayID) => _openSSE(o || orchestrator, tenantId, confDisplayID, participantDisplayID),
      dotconfCloseSSE:    ()  => _closeSSE(),

      // Presence
      dotconfMarkViewed:  (o)  => _markDotConfViewed(o || orchestrator),
      
      _dotconfHookParticipantEmail: (o) => _hookParticipantEmail(o || orchestrator),

      // Internal helpers exposed for testing
      _getTenantId,
      _dotconfMetaOnly,
      _getCurrentDotConf,
      _getDotConfUserId,
      _getMyDotConfParticipantDisplayID,
      _saveDotConfContext,

      // Contact list
      dotconfGetContacts:                    (o) => _getDotConfContacts(o || orchestrator),
      dotconfUpsertContact:                  (o, contact) => _upsertDotConfContact(o || orchestrator, contact),
      dotconfRemoveContact:                  (o, id) => _removeDotConfContact(o || orchestrator, id),
      dotconfContactsAsParticipantDefaults:  (o) => _dotconfContactsAsParticipantDefaults(_getDotConfContacts(o || orchestrator)),

      // Participant identification
      dotconfIsIdentified:                   (o) => _isDotConfIdentified(o || orchestrator),
      dotconfRenderIdentifyUI:               (o) => _renderDotConfIdentifyUI(o || orchestrator),
      dotconfMatchParticipants:              (o, q) => _matchDotConfParticipants(o || orchestrator, q),
      
      // CLoudflare-PIN
      dotconfStartLayout:    (o) => dotconfStartLayout(o || orchestrator),
      dotconfStopLayout:     ()  => dotconfStopLayout(),
      dotconfSetBubbleLayout: (opts) => _dotconfSetBubbleLayout(opts),   // this screen only; host changes go through the server
      dotconfSetSensitivity:  (opts) => _dotconfSetSensitivity(opts),   // { minLevel, startDb, aboveFloorDb, minSwingDb, hangMs, confirmTicks }
      dotconfBuildLayoutToggle: () => _dotconfBuildLayoutToggle(orchestrator),   // null for participants
      dotconfBuildBrandKitButton: () => _dotconfBuildBrandKitButton(orchestrator), // host, show conferences; else null
      dotconfOpenBrandKit:      () => _dotconfOpenBrandKit(orchestrator),
      dotconfPinParticipant: (o, participantDisplayID) => _dotconfPinParticipant(o || orchestrator, participantDisplayID),
      dotconfHandleInviteClick: (o) => _dotconfHandleInviteClick(o || orchestrator),
      dotconfShouldShowInviteButton: (o) => _dotconfShouldShowInviteButton(o || orchestrator),
      dotconfApplyStaticPresenceStyles: (o) => _dotconfApplyStaticPresenceStyles(o || orchestrator),

      // Self-view
      dotconfRenderSelfView:                 (stream, name) => _renderDotConfSelfView(stream, name),
      dotconfUpdateSelfViewStream:           (stream) => _updateDotConfSelfViewStream(stream),
      dotconfRemoveSelfView:                 () => _removeDotConfSelfView(),
      _dotconfReady: true,
      dotconfOnDotHover: (dot, item) => _dotconfOnDotHover(orchestrator, dot, item)
    });

    
    console.log("[dotconf] ext.js installed");
  }
  
  window.addEventListener('online', () => {
    if (_peerConnection && _peerConnection.connectionState !== 'closed' &&
        _peerConnection.connectionState !== 'new') {
      console.log('[dotconf] network back online — restarting ICE');
      _peerConnection.restartIce();
    }
  });


  // ─────────────────────────────────────────────────────────────────────────────
  // Boot
  // ─────────────────────────────────────────────────────────────────────────────

  if (window.app) {
      install(window.app);
      _dotconfInstallHostParticipantHook(window.app);
  } else {
      window.addEventListener('orchestratorReady', function(e) {
          install(e.detail || window.app);
          _dotconfInstallHostParticipantHook(e.detail || window.app);
      });
  }
  
  // Diagnostic: current audio level per participant, e.g. setInterval(() => console.table(__dotconfLevels()), 1000)
  window.__dotconfLevels = function() {
    var conf = window.app && _getCurrentDotConf(window.app);
    var out = {};
    (conf && conf.participants || []).forEach(p => {
      var lvl = _getAudioLevel(p.displayID);
      var floor = _noiseFloorDb[p.displayID];
      out[p.name || p.displayID] = {
        level: +lvl.toFixed(3),
        dB: +_levelDb(lvl).toFixed(1),
        backgroundDb: floor === undefined ? null : +floor.toFixed(1),
        swingDb: +Math.min(99, _levelSwingDb(p.displayID)).toFixed(1),
        speaking: _isSpeechLevel(p.displayID, lvl, !!_speakingStarted[p.displayID]),
        confirmed: !!_speakingConfirmed[p.displayID]
      };
    });
    return out;
  };

  // TEMP diagnostic — remove after debugging
  window.__dotconfDiag = function() {
    var pc = _peerConnection;
    return {
      myId:       _cachedMyId,
      mySession:  _mySessionId,
      midMap:     Object.assign({}, _midToTrackName),
      roster:     Object.fromEntries(Object.entries(_roster).map(([id, r]) =>
                    [id, { audio: r.audioTrackId, video: r.videoTrackId, session: r.cfSessionId,
                           videoSubscribed: !!r._videoSubscribed, videoMid: r._videoMid }])),
      trackKeys:  Object.keys(_tracks),
      transceivers: pc ? pc.getTransceivers().map(t => ({
                    mid: t.mid, dir: t.currentDirection,
                    kind: t.receiver.track && t.receiver.track.kind,
                    recvTrackId: t.receiver.track && t.receiver.track.id })) : null
    };
  };

})();