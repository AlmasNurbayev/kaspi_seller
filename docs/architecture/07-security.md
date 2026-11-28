[← Оглавление](README.md)

# 7. Авторизация и безопасность

- **Вход**: логин + пароль → `argon2id` (m=64 MB, t=3, p=2). После 5 неудачных попыток подряд — блокировка на 15 минут (`locked_until`), плюс общий rate limit на IP.
- **Сессия**: случайный 32-байтный токен в cookie `sid` (`HttpOnly`, `Secure`, `SameSite=Strict`), в БД хранится только `sha256`. Срок скользящий, 30 дней. Выход и смена пароля удаляют сессии пользователя.
- **CSRF**: `SameSite=Strict` + проверка заголовка `X-Requested-With` на изменяющих запросах.
- **Роли**:
  - `admin` — всё, включая пользователей, настройки, токен Kaspi, перепроведение, физическое удаление документов;
  - `manager` — документы склада, заказы (принять/отменить), цены, загрузки, расходы;
  - `viewer` — только просмотр и отчёты.
- **Организации**: роль общая, а доступ ограничен списком `user_organizations` (admin — ко всем). Middleware берёт организацию из заголовка `X-Org-Id`, проверяет доступ и кладёт `org_id` в контекст запроса. Каждый репозиторий фильтрует по нему, а составные FK в БД страхуют от ошибок в коде.
- **Telegram**: в профиле админки — «Привязать Telegram» → одноразовый 6-значный код (10 минут) → `/start 123456` в боте → `users.tg_chat_id`. Бот отвечает только привязанным активным пользователям, права те же, что у роли.
- **Секреты**: токен Kaspi API шифруется AES-GCM, ключ берётся из переменной окружения. Ссылка на прайс-лист содержит длинный случайный токен (`/feed/{token}/kaspi.xml`).
- **Аудит**: проведения, отмены проведения, пометки на удаление, изменения цен, действия с заказами через API и вход пишутся в `audit_log`.

```go
// auth/session.go
func (s *Service) Login(ctx context.Context, login, password, ip, ua string) (token string, err error) {
	u, err := s.store.UserByLogin(ctx, login)
	if err != nil || !u.IsActive || (u.LockedUntil.Valid && u.LockedUntil.Time.After(s.clock.Now())) {
		_, _ = argon2id.ComparePasswordAndHash(password, dummyHash) // выравниваем время ответа
		return "", ErrInvalidCredentials
	}
	if ok, _ := argon2id.ComparePasswordAndHash(password, u.PasswordHash); !ok {
		_ = s.store.RegisterFailedLogin(ctx, u.ID) // +1, при 5 → locked_until = now()+15m
		return "", ErrInvalidCredentials
	}
	raw := make([]byte, 32)
	_, _ = rand.Read(raw)
	token = base64.RawURLEncoding.EncodeToString(raw)
	sum := sha256.Sum256([]byte(token))
	err = s.store.CreateSession(ctx, store.Session{
		TokenHash: sum[:], UserID: u.ID, ExpiresAt: s.clock.Now().Add(30 * 24 * time.Hour), IP: ip, UserAgent: ua,
	})
	return token, err
}
```
