# HAMOS API

Node.js 20.20+ · Express · MySQL 8

## Đăng nhập và dashboard cá nhân

Chạy `npm run migrate` để tạo thêm bảng `users`, `sessions` và `personal_records`. Migration giữ nguyên dữ liệu portfolio hiện có.

Tạo tài khoản riêng từ terminal tại thư mục `HAMOS-BE/api`:

```powershell
npm run create-user
```

Nhập email, tên hiển thị và mật khẩu từ 12 đến 256 ký tự. Mật khẩu được ẩn khi nhập trên terminal tương tác và chỉ lưu dưới dạng scrypt có salt ngẫu nhiên. Không có tài khoản mặc định hoặc đăng ký công khai. Có thể chạy lại lệnh để tạo một tài khoản khác; dữ liệu mỗi tài khoản được tách riêng.

Chạy API bằng `npm start`, chạy frontend bằng `npm run dev` trong `HAMOS-FE`, rồi mở `http://localhost:8080/login`. Đăng nhập thành công chuyển đến `/dashboard`; truy cập dashboard khi chưa có phiên sẽ quay lại login. Trong môi trường local, Vite proxy `/api` đến `http://127.0.0.1:3000`; để trống `VITE_API_URL` để dùng proxy. Đặt `CORS_ORIGINS=http://localhost:8080` (hoặc bổ sung vào danh sách hiện có).

Dashboard gồm tổng quan, board công việc, timeline gộp lịch hẹn với hạn công việc và sổ thu/chi VNĐ. Hỗ trợ thêm, sửa, xóa, đổi trạng thái, tìm kiếm và lọc tài chính theo tháng. Các số tổng hợp được tính từ giao dịch người dùng đã nhập, không có dữ liệu tài chính mẫu. Số dư là tổng thu trừ tổng chi của toàn bộ sổ; để ghi số dư ban đầu, thêm giao dịch thu với danh mục “Số dư đầu kỳ”. Đây là sổ ghi chép thủ công, chưa kết nối ngân hàng hoặc đồng bộ lịch bên ngoài.

### API riêng tư

- `POST /api/auth/login` nhận `{ "email": "...", "password": "..." }`, tạo cookie phiên `hamos_session` HttpOnly, SameSite=Lax, hạn 12 giờ.
- `GET /api/auth/me` trả `{ user: { id, email, name } }` hoặc HTTP 401.
- `POST /api/auth/logout` thu hồi phiên trong MySQL và xóa cookie.
- `GET /api/workspace/tasks`, `/events`, `/transactions` trả `{ items, nextOffset }`; trang tối đa 200 mục, dùng `?offset=200` cho trang tiếp. Frontend tải đủ các trang.
- `POST /api/workspace/:kind` thêm dữ liệu; `PUT /api/workspace/:kind/:id` thay toàn bộ nội dung; `DELETE /api/workspace/:kind/:id` xóa dữ liệu thuộc tài khoản đang đăng nhập.
- Mọi yêu cầu ghi dùng `Content-Type: application/json`. Trình duyệt phải có origin được cho phép. Không gửi token phiên trong URL hoặc localStorage.

Nội dung các loại dữ liệu (không gửi `id` trong POST/PUT):

```json
{
  "tasks": { "title": "Hoàn thiện portfolio", "notes": "", "status": "todo", "priority": "high", "dueDate": "2026-11-25" },
  "events": { "title": "Trao đổi dự án", "notes": "", "startsAt": "2026-11-25T02:00:00.000Z", "endsAt": "2026-11-25T03:00:00.000Z" },
  "transactions": { "title": "Lương tháng", "notes": "", "type": "income", "amount": 15000000, "date": "2026-11-23", "category": "Lương" }
}
```

`dueDate` có thể là chuỗi rỗng. `status`: `todo`, `doing`, `done`; `priority`: `low`, `medium`, `high`; `type`: `income`, `expense`. Số tiền là số nguyên dương VNĐ, tối đa 1.000.000.000.000 mỗi giao dịch. Lịch hẹn lưu UTC và hiển thị UTC+7. Tài khoản không được xem hoặc thay đổi dữ liệu của tài khoản khác.

### Kiểm thử và triển khai

`npm test` chạy kiểm tra hash mật khẩu, validation và tích hợp HTTP/MySQL. Kiểm thử tích hợp dùng `DATABASE_URL`, tạo tài khoản tạm riêng rồi dọn dữ liệu bằng ID trong `finally`; cần chạy migration trước. Các kiểm tra bao gồm cách ly tài khoản, cookie, hết hạn/thu hồi phiên, CRUD, CSRF và giới hạn 10 lần đăng nhập/IP/15 phút. Bộ giới hạn hiện nằm trong bộ nhớ của một tiến trình; nếu triển khai nhiều instance, cần chuyển bộ giới hạn sang kho chung.

Khi triển khai, dùng HTTPS, đặt `NODE_ENV=production` để cookie có `Secure`, cấu hình `HOST=0.0.0.0` nếu hosting yêu cầu, và reverse proxy `/api` cùng origin với frontend. Không dùng một domain khác site cho API vì cookie SameSite và kiểm tra origin không hỗ trợ luồng đó. Đặt `CORS_ORIGINS` đúng origin frontend. Frontend hosting phải fallback `/login`, `/dashboard` về `index.html`. Tài khoản được tạo từ terminal quản trị; chưa có luồng tự đặt lại mật khẩu qua email.

## Kết nối MySQL local

### Chạy MySQL bằng Docker Desktop

Từ thư mục API, tạo `.env` từ `.env.example` nếu chưa có. Đặt cùng một mật khẩu vào `HAMOS_MYSQL_PASSWORD` và phần mật khẩu trong `DATABASE_URL` trước khi khởi tạo Docker. Có thể tạo mật khẩu hex bằng lệnh bên dưới.

```powershell
cd D:\FPTU_SUPPORT\HAMOS\HAMOS-BE\api
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
```

```dotenv
HAMOS_MYSQL_PASSWORD=mat_khau_local
DATABASE_URL=mysql://hamos:mat_khau_local@127.0.0.1:3307/hamos
```

```powershell
docker compose -p hamos-mysql up -d --wait db
```

Docker dùng cổng 3307 trên localhost và lưu dữ liệu trong volume. Nếu cần cổng khác, đặt `HAMOS_DB_PORT` trong `.env` và thay cổng tương ứng trong `DATABASE_URL`.

### Dùng MySQL đã cài trên Windows

Tạo database `hamos` và một tài khoản MySQL có quyền tạo bảng, đọc và ghi dữ liệu trong database đó. Đặt `DATABASE_URL=mysql://user:password@127.0.0.1:3306/hamos` với thông tin của tài khoản. Mã hóa URL cho các ký tự đặc biệt trong mật khẩu, ví dụ `@` thành `%40`.

### Chạy API

Đặt `ADMIN_TOKEN` bằng chuỗi ngẫu nhiên nếu cần dùng các route ghi portfolio, hoặc để trống nếu chỉ cần đọc. Đặt `CORS_ORIGINS=http://localhost:8080` để khớp cổng frontend hiện tại. Đăng nhập dashboard sử dụng tài khoản riêng, không dùng `ADMIN_TOKEN`.

```powershell
npm ci
npm run migrate
npm start
```

Migration tạo bảng và nhập ba dự án mẫu song ngữ trong lần chạy đầu tiên. Chạy lại migration giữ các chỉnh sửa đã lưu trong MySQL. Mở PowerShell khác để kiểm tra.

```powershell
Invoke-RestMethod http://localhost:3000/health
Invoke-RestMethod http://localhost:3000/api/projects
```

`/health` kiểm tra tiến trình Express. `/api/projects` kiểm tra cả kết nối và bảng MySQL.

## Nối frontend

Tại `HAMOS-FE`, sao chép `.env.example` thành `.env.local`, rồi chạy `npm run dev`. Nếu chạy backend trên Render, đặt `VITE_API_URL` thành URL HTTPS của service và build lại frontend. Thêm origin thực tế của frontend vào `CORS_ORIGINS` của API, ví dụ `https://portfolio.example.com`. Có thể khai báo nhiều origin, phân cách bằng dấu phẩy.

Frontend dùng nội dung đi kèm trong lúc đợi API hoặc khi API gặp lỗi. Một danh sách rỗng hợp lệ từ API sẽ hiện trạng thái chưa có dự án.

## Quản lý dự án qua API

- `GET /api/projects` trả danh sách công khai theo thứ tự `position`.
- `POST /api/projects` tạo dự án. Xem [dữ liệu mẫu](./projects.seed.json) để biết cấu trúc JSON. `id` là slug, `artwork` chọn một trong ba mẫu `form`, `matcha`, `orbit`.
- `PATCH /api/projects/:id` cập nhật các trường cấp cao. Khi gửi `translations`, gửi đủ cả hai ngôn ngữ và bốn trường của mỗi ngôn ngữ.
- `DELETE /api/projects/:id` xóa dự án.

Ba phương thức ghi yêu cầu header `Authorization: Bearer <ADMIN_TOKEN>`. Ví dụ đổi thứ tự của dự án `form` từ PowerShell.

```powershell
$token = Read-Host 'ADMIN_TOKEN' -MaskInput
Invoke-RestMethod http://localhost:3000/api/projects/form -Method Patch `
  -Headers @{ Authorization = "Bearer $token" } `
  -ContentType 'application/json' -Body '{"position":4}'
Remove-Variable token
```

## Public market data

`GET /api/market/fx` returns seven Vietnam calendar dates, each with `sourceDate` and foreign-currency-to-VND reference rates (USD, JPY, CNY, KRW; VND=1). Frankfurter v2 observations are fetched for the prior 14 days to seed non-publication days; carry-forward dates are marked, absent values are null. Cache: one hour and a new key each Vietnam calendar day.

`GET /api/market/quotes` returns independent `stocks`, `gold`, and `coins` feeds, each with rows, `receivedAt`, `stale`, and `error`. Stock sources: DNSE public chart API, VNINDEX/FPT/VCB/HPG; last valid one-minute close, prior trading-day comparison, daily OHLC and volume. Stock prices convert from thousand VND to VND; index remains points. Cache: 30 seconds. Gold source: `api.gold-api.com/price/XAU`, USD per troy ounce, cache 15 seconds. Crypto source: Binance market-data-only REST ticker24hr for BTC/ETH/BNB/SOL against USDT, cache 15 seconds.

All upstream URLs and symbols are fixed server-side; there is no arbitrary proxy URL or client-supplied credential. Requests time out after 10 seconds, concurrent loads are deduplicated, stale successful responses are retained on provider failure, and failed asset groups do not suppress successful groups. These routes contain public market data only and do not change user accounts or financial records. The frontend separately consumes public Binance ticker streams for ~1-second coin updates, preserving per-quote timestamps and reconnecting with backoff.

These sources do not supply a licensed tick-by-tick Vietnamese exchange feed or domestic SJC buy/sell prices. The UI states the candle interval, source observation times and spot-gold conversion basis. Provider documentation: https://frankfurter.dev/ , https://developers.dnse.com.vn/docs/dnse/market-data/ , https://gold-api.com/docs , https://developers.binance.com/docs/binance-spot-api-docs/web-socket-streams .

`GET /api/market/history/:group/:symbol` is allowlisted to the same nine assets. Stocks: latest one-minute trading session, prices normalized to VND/points. Coins: 96 fifteen-minute Binance candles over 24h. Gold: seven Frankfurter daily reference XAU rates, inverted to USD/troy ounce. Successful history is cached for 30 seconds (gold one hour), retained on failure, and includes the observation period. Invalid asset/group requests return 400 without calling any upstream. `/api/market/quotes?coins=0` skips redundant coin REST requests while the frontend WebSocket is healthy; stocks and gold remain available.
