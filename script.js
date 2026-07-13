// ============================================================
// [중요] 웹 브라우저 주소로 접속했을 때 Index.html 화면을 그려주는 함수
// ============================================================
function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('수학 그래프 파이터')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ============================================================
// 실시간 게임 데이터 동기화 백엔드 엔진
// ⚠️ 참고: Index.html이 Firebase로 직접 통신하는 버전으로 바뀌면서
// 아래 함수들은 더 이상 클라이언트에서 호출되지 않습니다 (죽은 코드).
// doGet()만 실제로 사용됩니다.
// ============================================================
var cache = CacheService.getScriptCache();

// ------------------------------------------------------------
// [핵심 수정] 락(Lock) 헬퍼
// 기존 코드는 getRoomData() -> 수정 -> saveRoomData() 이 3단계가
// 락 없이 실행되었다. 방장(P1)과 도전자(P2)가 초당 수십 회씩
// 동시에 같은 캐시 키를 read-modify-write 하다 보니, 두 요청이
// 겹치는 순간 나중에 저장하는 쪽이 상대방이 방금 쓴 최신 데이터를
// "오래된 값"으로 덮어써버리는 race condition이 발생했다.
// 이게 도전자 화면이 순간적으로 멈췄다 튀는 "렉"의 진짜 원인이다.
// 아래 withRoomLock으로 읽기~쓰기 구간을 원자적으로 묶어서 해결한다.
// ------------------------------------------------------------
function withRoomLock(key, mutatorFn) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(5000); // 최대 5초까지 락을 기다림
  } catch (e) {
    throw new Error('서버가 혼잡합니다. 잠시 후 다시 시도해 주세요.');
  }
  try {
    var roomData = getRoomData(key);
    var result = mutatorFn(roomData);
    saveRoomData(key, roomData);
    return result;
  } finally {
    lock.releaseLock();
  }
}

// 1. 로비 상태 및 게임방 데이터를 동기화하는 함수
function syncLobbyState(roomCode, role, playerState) {
  if (!roomCode) return null;
  var key = 'room_' + roomCode;
  return withRoomLock(key, function (roomData) {
    if (role === 'P1') {
      roomData.meta.p1Ready = playerState.ready;
      roomData.p1.skills = playerState.skills || [];
    } else if (role === 'P2') {
      roomData.meta.p2Ready = playerState.ready;
      roomData.p2.skills = playerState.skills || [];
    }
    return roomData;
  });
}

// 2. 방장이 강제로 게임을 시작할 때 호출되는 함수
function forceStartGame(roomCode) {
  var key = 'room_' + roomCode;
  return withRoomLock(key, function (roomData) {
    roomData.meta.phase = 'countdown';
    return roomData;
  });
}

// 3. 방의 현재 상태를 가져오는 함수 (로비 폴링 및 관전자용)
// 읽기 전용 호출이므로 락이 필요 없다 (다른 쓰기 요청과 경합하지 않음).
function getRoomCurrentState(roomCode) {
  if (!roomCode) return null;
  var key = 'room_' + roomCode;
  return getRoomData(key);
}

// 4. 인게임 실시간 패킷 교환 라우터
function syncInGameRouter(roomCode, packet) {
  if (!roomCode) return null;
  var key = 'room_' + roomCode;

  return withRoomLock(key, function (roomData) {
    if (packet.role === 'P1') {
      if (packet.meta) {
        roomData.meta = packet.meta;
      }
      roomData.p1.phys = packet.p1 || null;

      var response = {
        p2: {
          input: roomData.p2.input,
          justPressed: roomData.p2.justPressedQueue || [],
        },
      };
      roomData.p2.justPressedQueue = [];
      return response;
    } else if (packet.role === 'P2') {
      if (packet.p2) {
        if (packet.p2.input) roomData.p2.input = packet.p2.input;
        if (
          Array.isArray(packet.p2.justPressed) &&
          packet.p2.justPressed.length > 0
        ) {
          if (!roomData.p2.justPressedQueue) roomData.p2.justPressedQueue = [];
          roomData.p2.justPressedQueue = roomData.p2.justPressedQueue.concat(
            packet.p2.justPressed
          );
        }
      }
      return roomData;
    }

    return roomData;
  });
}

// === 내부 캐시 헬퍼 함수 ===
// 주의: 아래 두 함수는 반드시 withRoomLock()의 콜백 안에서만 호출되어야
// read-modify-write가 원자적으로 보장된다. 락 없이 단독 호출하지 말 것.
function getRoomData(key) {
  var cached = cache.get(key);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (e) {}
  }
  return {
    p1: { skills: [], phys: null },
    p2: {
      skills: [],
      input: { left: false, right: false, up: false },
      justPressedQueue: [],
    },
    meta: { phase: 'lobby', p1Ready: false, p2Ready: false },
  };
}

function saveRoomData(key, data) {
  cache.put(key, JSON.stringify(data), 1800); // 30분 유지
}
