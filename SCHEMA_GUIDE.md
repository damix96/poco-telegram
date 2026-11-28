# SCHEMA_GUIDE.md — Формат динамического UI для `poco-telegram`

Этот гайд описывает формат `UiSchema` для:
1. Агента (`agy`) при вызове MCP-инструмента `telegram_send_schema(schema)`.
2. Разработки переиспользуемых шаблонов в `src/templates/` с помощью `SchemaBuilder`.

---

## 1. Структура `UiSchema`

```json
{
  "version": 1,
  "start": "main",
  "ttlSeconds": 604800,
  "views": {
    "main": {
      "kind": "view",
      "text": "Выберите действие",
      "parseMode": "HTML",
      "buttons": [
        [
          { "key": "go_gallery", "label": "🖼 Галерея", "action": { "type": "goto", "view": "gallery" } },
          { "key": "turn_light", "label": "💡 Свет", "action": { "type": "ha", "domain": "light", "service": "toggle", "target": { "entity_id": "light.kitchen" }, "toast": "Свет переключён" } }
        ]
      ]
    },
    "gallery": {
      "kind": "carousel",
      "title": "Последние кадры",
      "wrap": true,
      "items": [
        {
          "media": { "type": "photo", "source": "/home/user/poco-assist/workspace/intercom/1.jpg" },
          "caption": "Кадр 1",
          "buttons": [
            [
              { "key": "ask_who", "label": "Кто это?", "action": { "type": "ask", "prompt": "Опиши, кто на кадре 1.jpg", "once": true } }
            ]
          ]
        }
      ],
      "footerButtons": [
        [
          { "key": "back", "label": "⬅ Назад", "action": { "type": "back" } }
        ]
      ]
    }
  }
}
```

### Ограничения и правила валидации (Zod)
- `version`: всегда `1` (опционально, по умолчанию `1`).
- `start`: имя стартового экрана — **обязательно** должно присутствовать в `views`.
- `views`: непустой словарь экранов (`kind: "view"` или `kind: "carousel"`).
- `button.key`: `^[a-zA-Z0-9_-]+$`, длина `1..32` (лимит `callback_data` в Telegram — 64 байта, формат `ui:<8hex>:<key>`). Ключи должны быть уникальны в пределах одного экрана (и не пересекаться между `item.buttons` и `footerButtons` в карусели).
- `button.label`: `1..64` символов.
- В каждом ряду `1..8` кнопок.
- Все цели `goto.view` и `ha.goto` **обязательно** должны существовать в `views`.

---

## 2. Типы действий (`action.type`)

### Локальные (0 вызовов LLM — выполняются мгновенно в `core`)
| `type` | Поля | Поведение |
|---|---|---|
| `goto` | `view`, `toast?` | Сохраняет текущий экран в стек `history` и переходит на `view`. |
| `back` | `toast?` | Возвращает на предыдущий экран из стека `history`. |
| `prev` / `next` | `toast?` | Листает карусель назад/вперёд (в карусели кнопки `[◀] [1/N] [▶]` добавляются автоматически). |
| `ha` | `domain`, `service`, `data?`, `target?`, `toast?`, `refresh?`, `goto?` | Прямой вызов Home Assistant API. При `refresh: true` пересобирает шаблон (если задан `templateName`). |
| `template` | `name`, `params?`, `toast?` | Переключает сообщение на указанный шаблон (`ask`, `carousel`, `intercom`, `controls`). |

### AI-кнопки (вызывают `agy`)
| `type` | Поля | Поведение |
|---|---|---|
| `ask` | `prompt`, `once?`, `toast?` | Отправляет `prompt` в `poco-assist` от имени нажавшего. При `once: true` кнопка помечается `✓` и повторные нажатия игнорируются. |

---

## 3. Готовые шаблоны (`telegram_send_template`)

### `ask` — вопрос с вариантами
```json
{
  "name": "ask",
  "params": {
    "question": "Выключить свет в спальне?",
    "columns": 2,
    "options": [
      { "label": "Да, выключить", "ha": { "domain": "light", "service": "turn_off", "target": { "entity_id": "light.bedroom" } } },
      { "label": "Через 10 минут", "prompt": "Поставь таймер выключить light.bedroom через 10 минут", "once": true }
    ]
  }
}
```

### `carousel` — фото/видео галерея
```json
{
  "name": "carousel",
  "params": {
    "title": "Кадры за сегодня",
    "items": [
      { "media": { "type": "photo", "source": "/path/to/1.jpg" }, "caption": "12:05" },
      { "media": { "type": "photo", "source": "/path/to/2.jpg" }, "caption": "14:20" }
    ]
  }
}
```

### `intercom` — карточка домофона и история кадров
```json
{
  "name": "intercom",
  "params": {
    "title": "🔔 Домофон",
    "callerNote": "Курьер у подъезда"
  }
}
```

### `controls` — живой пульт Home Assistant и статус POCO F1
```json
{
  "name": "controls",
  "params": {
    "section": "main"
  }
}
```

---

## 4. Создание шаблонов через `SchemaBuilder`

```ts
import { SchemaBuilder, act } from "../core/schema";

const schema = SchemaBuilder.create()
  .view("main", {
    text: "Главное меню",
    buttons: [[{ key: "go_info", label: "Инфо", action: act.goto("info") }]],
  })
  .view("info", {
    text: "Подробности",
    buttons: [[{ key: "back", label: "⬅ Назад", action: act.back() }]],
  })
  .start("main")
  .build();
```

`SchemaBuilder` накапливает литеральный union `TViews`, запрещает дубликаты имён экранов на этапе компиляции (`VIEW_ALREADY_EXISTS`), даёт автодополнение для `goto` и `start`, и валидирует итоговый JSON через `UiSchemaSchema.parse()`.
