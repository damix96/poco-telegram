#!/usr/bin/env python3
"""Render a 3-panel dark-theme PNG battery health & drain chart using Pillow."""
import json
import os
import sys
from datetime import datetime
from PIL import Image, ImageDraw, ImageFont


def load_font(size: int, bold: bool = False):
    candidates = (
        [
            "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "C:/Windows/Fonts/arialbd.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "C:/Windows/Fonts/arial.ttf",
        ]
    )
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                pass
    return ImageFont.load_default()


def draw_panel_box(draw, box, title, font_title):
    x0, y0, x1, y1 = box
    draw.rounded_rectangle(box, radius=12, fill=(24, 29, 38), outline=(48, 58, 74), width=1)
    draw.text((x0 + 16, y0 + 10), title, fill=(230, 237, 245), font=font_title)


def render_chart(report: dict, out_path: str):
    W, H = 960, 740
    img = Image.new("RGB", (W, H), (14, 18, 24))
    draw = ImageDraw.Draw(img)

    f_h1 = load_font(22, bold=True)
    f_h2 = load_font(16, bold=True)
    f_sm = load_font(13, bold=False)
    f_xs = load_font(11, bold=False)

    # Header
    latest = report.get("latest") or {}
    cap = latest.get("capacity")
    temp = latest.get("tempC")
    curr = latest.get("currentMa")
    header = "POCO F1 — Аналитика батареи и деградации"
    draw.text((24, 16), header, fill=(245, 248, 252), font=f_h1)

    now_str = datetime.now().strftime("%d.%m %H:%M")
    status_bits = [f"Обновлено: {now_str}"]
    if cap is not None:
        status_bits.append(f"Заряд: {cap}%")
    if temp is not None:
        status_bits.append(f"Темп: {temp}°C")
    if curr is not None:
        status_bits.append(f"Ток: {curr:+.0f} мА")
    status_bits.append(f"Циклы: {report.get('equivalentCycles', 0):.2f}")
    draw.text((24, 46), "  ·  ".join(status_bits), fill=(150, 166, 188), font=f_sm)

    # Verdict banner
    v_level = report.get("verdictLevel", "info")
    v_color = (245, 158, 11) if v_level == "warn" else (34, 197, 94) if v_level == "ok" else (96, 165, 250)
    v_bg = (58, 40, 18) if v_level == "warn" else (18, 48, 34) if v_level == "ok" else (22, 38, 60)
    draw.rounded_rectangle((24, 72, W - 24, 108), radius=8, fill=v_bg, outline=v_color, width=1)
    verdict = report.get("verdictText", "")
    # Strip leading emoji for crisp font rendering
    verdict_clean = verdict.lstrip("⚠️🟢⏳🔥 ").strip() or verdict
    draw.text((38, 81), f"Вердикт: {verdict_clean}", fill=(240, 245, 250), font=f_sm)

    # --- Panel 1: Charge (%) & Temp (°C) over last 48h ---
    p1 = (24, 122, W - 24, 342)
    draw_panel_box(draw, p1, "1. Заряд (%) и температура (°C) за последние 48ч", f_h2)
    gx0, gy0, gx1, gy1 = p1[0] + 54, p1[1] + 42, p1[2] - 54, p1[3] - 32
    # Grid lines 0..100%
    for pct in (0, 30, 50, 80, 100):
        y = gy1 - int((pct / 100.0) * (gy1 - gy0))
        color = (62, 74, 92) if pct in (30, 80) else (36, 44, 56)
        draw.line((gx0, y, gx1, y), fill=color, width=1)
        draw.text((gx0 - 40, y - 7), f"{pct}%", fill=(125, 140, 160), font=f_xs)

    samples = report.get("recentSamples48h") or []
    if len(samples) >= 2:
        t_min = samples[0]["ts"]
        t_max = max(samples[-1]["ts"], t_min + 60_000)
        cap_pts = []
        temp_pts = []
        for s in samples:
            x = gx0 + int(((s["ts"] - t_min) / (t_max - t_min)) * (gx1 - gx0))
            yc = gy1 - int((max(0, min(100, s["capacity"])) / 100.0) * (gy1 - gy0))
            cap_pts.append((x, yc))
            if s.get("tempC") is not None:
                tc = max(15.0, min(55.0, float(s["tempC"])))
                yt = gy1 - int(((tc - 15.0) / 40.0) * (gy1 - gy0))
                temp_pts.append((x, yt))

        if len(cap_pts) >= 2:
            draw.line(cap_pts, fill=(56, 189, 248), width=3)
        if len(temp_pts) >= 2:
            draw.line(temp_pts, fill=(251, 146, 60), width=2)

        # Right axis for Temp (15..55°C)
        for tc in (20, 30, 40, 50):
            y = gy1 - int(((tc - 15.0) / 40.0) * (gy1 - gy0))
            draw.text((gx1 + 8, y - 7), f"{tc}°C", fill=(251, 146, 60), font=f_xs)

        # Time labels
        for frac in (0.0, 0.5, 1.0):
            ts_val = t_min + (t_max - t_min) * frac
            lbl = datetime.fromtimestamp(ts_val / 1000.0).strftime("%d.%m %H:%M")
            tx = gx0 + int(frac * (gx1 - gx0)) - (0 if frac == 0 else 36 if frac == 0.5 else 72)
            draw.text((tx, gy1 + 8), lbl, fill=(135, 150, 170), font=f_xs)
    else:
        draw.text((gx0 + 180, (gy0 + gy1) // 2 - 8), "Накапливаем точки (замер каждые 2 мин)...", fill=(135, 150, 170), font=f_sm)

    # --- Panel 2: Daily Drain Rate (%/h) ---
    p2 = (24, 356, W - 24, 548)
    draw_panel_box(draw, p2, "2. Скорость разряда по дням (%/час) — вчера vs сегодня", f_h2)
    bx0, by0, bx1, by1 = p2[0] + 54, p2[1] + 44, p2[2] - 24, p2[3] - 32
    daily = [d for d in (report.get("dailyDrain") or []) if d.get("dischargeHours", 0) > 0.05][-10:]
    if daily:
        max_rate = max([d["drainPctPerHr"] for d in daily] + [1.0]) * 1.25
        for frac in (0.0, 0.5, 1.0):
            y = by1 - int(frac * (by1 - by0))
            draw.line((bx0, y, bx1, y), fill=(36, 44, 56), width=1)
            draw.text((bx0 - 46, y - 7), f"{max_rate * frac:.1f}%", fill=(125, 140, 160), font=f_xs)

        slot_w = max(24, (bx1 - bx0) // max(1, len(daily)))
        bar_w = min(52, int(slot_w * 0.6))
        base7 = report.get("baseline7dDrainPctPerHr")
        if base7 is not None and base7 > 0:
            yb = by1 - int(min(1.0, base7 / max_rate) * (by1 - by0))
            draw.line((bx0, yb, bx1, yb), fill=(168, 85, 247), width=2)
            draw.text((bx1 - 125, yb - 16), f"Среднее 7д: {base7:.1f}%/ч", fill=(192, 132, 252), font=f_xs)

        for idx, d in enumerate(daily):
            cx = bx0 + idx * slot_w + slot_w // 2
            rate = d["drainPctPerHr"]
            bh = int(min(1.0, rate / max_rate) * (by1 - by0))
            is_last = idx == len(daily) - 1
            bar_col = (245, 158, 11) if (is_last and v_level == "warn") else (56, 189, 248) if is_last else (71, 120, 165)
            draw.rounded_rectangle((cx - bar_w // 2, by1 - bh, cx + bar_w // 2, by1), radius=4, fill=bar_col)
            draw.text((cx - 18, by1 - bh - 16), f"{rate:.1f}%", fill=(230, 237, 245), font=f_xs)
            day_short = d["day"][5:]  # MM-DD
            draw.text((cx - 18, by1 + 6), day_short, fill=(135, 150, 170), font=f_xs)
    else:
        draw.text((bx0 + 140, (by0 + by1) // 2 - 8), "Пока нет данных о разряде (телефон заряжается или сбор только начат)", fill=(135, 150, 170), font=f_sm)

    # --- Panel 3: SOH / Degradation & Summary ---
    p3 = (24, 562, W - 24, H - 18)
    draw_panel_box(draw, p3, "3. Деградация батареи (SOH % и реальная ёмкость мАч)", f_h2)
    soh_hist = report.get("sohHistory") or []
    sx0, sy0, sx1, sy1 = p3[0] + 54, p3[1] + 44, p3[2] - 260, p3[3] - 24

    if len(soh_hist) >= 1:
        for pct in (60, 80, 100):
            y = sy1 - int(((pct - 50) / 55.0) * (sy1 - sy0))
            draw.line((sx0, y, sx1, y), fill=(36, 44, 56), width=1)
            draw.text((sx0 - 42, y - 7), f"{pct}%", fill=(125, 140, 160), font=f_xs)

        pts = []
        n = len(soh_hist)
        for i, item in enumerate(soh_hist):
            x = sx0 + (int((i / (n - 1)) * (sx1 - sx0)) if n > 1 else (sx1 - sx0) // 2)
            soh = max(50.0, min(105.0, float(item["sohPct"])))
            y = sy1 - int(((soh - 50.0) / 55.0) * (sy1 - sy0))
            pts.append((x, y))
        if len(pts) >= 2:
            draw.line(pts, fill=(34, 197, 94), width=3)
        for x, y in pts:
            draw.ellipse((x - 4, y - 4, x + 4, y + 4), fill=(34, 197, 94))
    else:
        draw.text((sx0 + 12, (sy0 + sy1) // 2 - 8), "Ждём первый цикл разряда/заряда >=10% для расчёта SOH", fill=(135, 150, 170), font=f_sm)

    # Right summary card inside Panel 3
    rx = p3[2] - 242
    ry = p3[1] + 40
    today_r = report.get("todayDrainPctPerHr")
    yest_r = report.get("yesterdayDrainPctPerHr")
    soh_v = report.get("latestSohPct")
    cap_mah = report.get("latestCapacityMah")
    lines = [
        f"Сегодня: {f'{today_r:.1f}%/ч' if today_r is not None else '—'}",
        f"Вчера: {f'{yest_r:.1f}%/ч' if yest_r is not None else '—'}",
        f"Циклов: {report.get('equivalentCycles', 0):.2f} (сегм: {report.get('completedSegments', 0)})",
        f"Ёмкость: {f'{cap_mah} мАч ({soh_v}%)' if cap_mah else 'накапливаем...'}",
        f"Макс T (24ч): {f'{report.get(\"maxTemp24h\")}°C' if report.get('maxTemp24h') is not None else '—'}",
    ]
    for i, line in enumerate(lines):
        draw.text((rx, ry + i * 21), line, fill=(215, 225, 238), font=f_sm)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    img.save(out_path, "PNG")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: render_battery_chart.py <output.png>", file=sys.stderr)
        sys.exit(1)
    payload = json.load(sys.stdin)
    render_chart(payload, sys.argv[1])
    print(sys.argv[1])
