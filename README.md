# Claude Agents — WhatsApp grubunda Claude Code

WhatsApp grubunda `@claude X start` ile gerçek bir Claude Code oturumu başlatırsın. Gruptaki herkes ona görev verir, agent aynı hafızayla devam eder. Token'lar agent'ı başlatanın hesabından gider. Agent'ı sadece sahibi `kill` edebilir.

## Kurulum

```bash
npm install
npm start
```

1. Terminalde bir QR çıkar. Bot olacak WhatsApp hesabında **Bağlı cihazlar → Cihaz bağla** ile okut. QR yerine kod istersen `PAIR_PHONE=905xxxxxxxxx npm start` kullan.
2. O hesabı arkadaş grubuna ekle.
3. Gruba `@claude help` yaz.

## Komutlar

| Komut | Ne yapar |
|---|---|
| `@claude X start` | X adında agent başlatır. Sahibi sen olursun, token'lar senden gider. |
| `@claude X <görev>` | X'e iş verir. Herkes yazabilir. |
| Agent'ın mesajına *yanıt* | Önüne `@claude` yazmadan doğrudan o agent'a gider. |
| `@claude X status` / `stop` | Durumu gösterir / süren görevi durdurur. |
| `@claude X kill` | Agent'ı kapatır. Sadece sahibi kullanabilir. |
| `@claude list` | Gruptaki agent'ları listeler. |
| `@claude logout` | Kayıtlı token'ını siler. |

Botun kişisini `@` ile etiketlemek de `@claude` yazmakla aynı işi görür. `@cloud` da kabul ediliyor.

**Özel sohbetler:** Agent'ı sadece bot hesabının sahibi çağırabilir. Karşı tarafın mesajları sadece bağlam olarak görülür, hiçbir şey tetiklemez.

**Görsel/dosya:** Agent'a fotoğraf ya da PDF gönderebilir, bir görsele yanıt verip soru sorabilirsin.

**Canlı tasarım:** Agent `public/` altına bir sayfa yazmaya başlayınca durum mesajına `👀 Canlı izle` linki gelir. Sayfa yazıldıkça tarayıcıda canlı oluşur.

## Kimin hesabı kullanılıyor?

- **Bot hesabının kendisi** (yani sen) agent başlatırsa bu bilgisayardaki `claude` girişi kullanılır. Token gerekmez.
- **Başka biri** başlatırsa bot ona bir kod verir. O kişi:
  1. kendi bilgisayarında `claude setup-token` çalıştırır (Pro/Max aboneliğinden gider; isterse `sk-ant-api…` API key de olur),
  2. bota **özelden** `/token KOD sk-ant-oat…` yazar.
- Token'lar `data/credentials.json` içinde AES-256-GCM ile şifreli durur. Anahtar `MASTER_KEY` env değişkeninden ya da `data/.master.key` dosyasından gelir.
- Her sahibin ayrı bir Claude config/oturum klasörü olur. Agent süreci yalnızca sahibinin token'ını görür.

## Mimari

```
 WhatsApp grubu
      │  (Baileys / WhatsApp Web)
      ▼
 whatsapp.ts ──► orchestrator.ts ──────────────► runtime.ts ──► Claude Agent SDK ──► Claude Code süreci
  mesaj alma       • "@claude X ..." ayrıştırma      • sahibin token'ı   (agent başına:      (Bash, dosyalar,
  gönderme         • yanıt → agent eşleme            • resume=sessionId   cwd = workspace)    web, subagent'lar)
  QR / bağlantı    • sahiplik, kill, stop            • ilerleme olayları
                   • agent başına iş kuyruğu
                        │            │
                    auth.ts       store.ts                artifacts.ts  ◄── tarayıcı
                 (şifreli token) (state.json)         /a/<agent>/… → workspace/public
```

- **Her agent:** kendine ait `data/workspaces/<id>/` klasörü, kendi Claude Code oturumu (`resume` ile hafıza), kendi kuyruğu. Agent'lar paralel çalışır; birinin uzun görevi diğerini bekletmez.
- **Durumlar:** `AUTHENTICATING → IDLE ⇄ RUNNING → TERMINATED`. Yeniden başlatmada yarım kalan görevler `IDLE` olur, oturum bir sonraki görevde kaldığı yerden sürer.
- **Paylaşım:** Agent `./public/` altına yazdığı HTML'leri `PUBLIC_URL/a/<id>/…` adresinde yayınlar ve linki gruba atar.

## Ayarlar (env)

| Değişken | Varsayılan | |
|---|---|---|
| `PUBLIC_URL` | Cloudflare tüneli | Linklerin başı. Boşsa `cloudflared` ile otomatik tünel açılır (IP gizli, her yerden açılır; adres her başlatmada değişir). |
| `TUNNEL` | `true` | `false` ise tünel açılmaz, linkler ev ağı adresiyle verilir. |
| `ALLOWED_GROUPS` | (hepsi) | `123@g.us,…`. Grup ID'leri konsolda görünür. |
| `SANDBOX` | `true` | Agent'ın Bash'i OS sandbox'ında çalışır: dosya yazma workspace ile sınırlı. |
| `CLAUDE_MODEL` | Claude Code varsayılanı | |
| `HOST_USES_LOCAL_LOGIN` | `true` | Bot hesabı bu makinenin `claude` girişini kullanır. |
| `MASTER_KEY` | otomatik dosya | Token şifreleme anahtarı. |

## Bilinen sınırlar

- **WhatsApp resmi değil.** Baileys, WhatsApp Web protokolünü taklit eder. Numara banlanabilir, o yüzden yedek numara kullan. Mesajlar ve medya yalnızca metin olarak işleniyor (resim, ses ve dosya yükleme henüz yok).
- **Agent'lar senin bilgisayarında çalışır, ama kendi klasörlerine kapalıdır.** Dosya araçları ve Bash (OS sandbox) agent'ın klasörü dışını okuyamaz ve yazamaz. Ortam değişkenlerin agent'a geçmez. Agent kendi ayarlarını değiştiremez. `npx tsx test/escape.ts` gerçek bir agent'la kaçış denemelerini çalıştırır.
- **Token WhatsApp üzerinden geliyor.** Uçtan uca şifreli ama sonuçta bot makinesinde duruyor. Kişi istediği an `@claude logout` yazabilir ya da token'ı claude.ai'dan iptal edebilir.
- **Kullanım:** Mesajlar token sayısını gösterir. Abonelik token'ı kullanım limitinden düşer; sadece API key ile bağlanan agent'larda tahmini $ da gösterilir.
- Bu ilk sürüm: tek süreç, JSON dosyası ile durum saklama. Agent'ın çalıştırdığı dev server'lar dışarı açılmıyor, sadece `public/` altındaki statik dosyalar yayınlanıyor.

## Test

```bash
npm run test:sim
```

Bu komut WhatsApp'sız ve token harcamadan routing, sahiplik, kill ve kuyruk senaryolarını çalıştırır (20 test).

```bash
REAL=1 npm run test:sim
```

Bu komut bu makinenin girişiyle gerçek bir Claude Code turu yapar.
