# 멤버 전용 실시간 채팅 서버

관리자가 닉네임과 접속 코드를 할당하면, 그 계정으로만 입장할 수 있는 채팅 서버예요. Claude 계정은 필요 없어요.

## 파일 구성 (모두 같은 폴더에 두세요)

package.json, server.js, index.html, render.yaml, README.md

## 사용 방법

- 관리자: 로그인 화면에서 "관리자로 로그인"을 누르고 관리자 비밀번호를 입력해요. 기본 비밀번호는 1029예요.
- 채팅방 위쪽 "👥 계정 관리"에서 닉네임을 입력하고 "할당"을 누르면 접속 코드가 만들어져요. (코드는 그때 한 번만 보여요)
- 멤버는 받은 닉네임과 코드로 입장해요. 코드 재발급·삭제를 하면 접속 중이던 사람은 바로 로그아웃돼요.

## 환경 변수 (Render의 Environment 메뉴)

| 이름 | 필수 | 설명 |
|---|---|---|
| ADMIN_PASSWORD | 선택 | 관리자 비밀번호. 없으면 기본값 1029를 써요. 바꾸려면 Render의 Environment에서 이 값을 설정하세요. |
| DATABASE_URL | 권장 | Postgres 주소. 없으면 파일에 저장해서 Render 무료 플랜에서는 재시작 때 계정과 대화가 사라져요. |
| SESSION_SECRET | 선택 | 로그인 유지 키. 비우면 ADMIN_PASSWORD를 써요. |

## 보안 참고

- 기본 비밀번호 1029는 4자리라서 약해요. 관리자 로그인은 전체에서 5번 틀리면 15분간 잠겨서 대입 공격은 막지만, 코드가 공개 저장소에 올라가면 비밀번호가 그대로 보여요. 저장소는 Private으로 두고, 가능하면 ADMIN_PASSWORD를 길게 바꿔 쓰세요.
- 비밀번호를 바꾸면 이미 로그인해 있던 관리자 세션은 무효가 돼요.

## 무료 DB 연결 (Neon)

1. https://neon.tech 에 가입하고 프로젝트를 만들어요.
2. 대시보드의 Connection string(postgresql:// 로 시작)을 복사해요.
3. Render 서비스의 Environment에 DATABASE_URL로 붙여 넣고 저장해요. 서버가 다시 시작되면 표가 자동으로 만들어져요.

## 내 컴퓨터에서 실행

    npm install
    ADMIN_PASSWORD=원하는비밀번호 npm start

http://localhost:3000 을 열어요.
