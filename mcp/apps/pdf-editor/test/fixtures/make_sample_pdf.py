# Sample one-pager PDF fixture built with ReportLab (embedded subset TTFs, real text, vector bars, table, image).
import sys
from reportlab.lib.pagesizes import A4
from reportlab.lib import colors
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph, Table, TableStyle
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfgen import canvas

REG, BOLD, IMG, OUT = sys.argv[1:5]
pdfmetrics.registerFont(TTFont("Brand", REG))
pdfmetrics.registerFont(TTFont("Brand-Bold", BOLD))
pdfmetrics.registerFontFamily("Brand", normal="Brand", bold="Brand-Bold")
W, H = A4
c = canvas.Canvas(OUT, pagesize=A4)
c.setTitle("Sample one-pager (PDF)")
# header bar with white headline on colour
c.setFillColor(colors.HexColor("#0033A0")); c.rect(0, H-45*mm, W, 45*mm, stroke=0, fill=1)
c.setFillColor(colors.white); c.setFont("Brand-Bold", 26)
c.drawString(15*mm, H-22*mm, "Laserschneiden neu gedacht")
c.setFont("Brand", 13); c.drawString(15*mm, H-32*mm, "TruLaser Serie 3000: mehr Teile, weniger Energie")
# body paragraph with an inline bold phrase, wrapped by reportlab
body = ParagraphStyle("body", fontName="Brand", fontSize=10.5, leading=15, textColor=colors.HexColor("#1A1A1A"))
p = Paragraph("Die neue Generation schneidet Baustahl, Edelstahl und Aluminium in einem Arbeitsgang. "
              "Mit dem <b>aktiven Geschwindigkeitsregler</b> bleibt die Kantenqualit\u00e4t auch bei wechselnden "
              "Blechdicken gleich. Das spart R\u00fcstzeit und senkt die Kosten pro Teil.", body)
w, h = p.wrap(95*mm, 100*mm); p.drawOn(c, 15*mm, H-60*mm-h)
# image
c.drawImage(IMG, 120*mm, H-115*mm, width=75*mm, height=56*mm, preserveAspectRatio=True, anchor="c")
# bullets
c.setFillColor(colors.HexColor("#0033A0")); c.setFont("Brand-Bold", 13); c.drawString(15*mm, H-125*mm, "Ihre Vorteile")
c.setFillColor(colors.HexColor("#1A1A1A")); c.setFont("Brand", 10.5)
for i, t in enumerate(["Bis zu 30 % weniger Energie pro Teil", "Automatische D\u00fcsenwechsel", "Preis ab 100.000 \u20ac"]):
    c.drawString(15*mm, H-133*mm-i*6*mm, "\u2022  " + t)
# small table
tbl = Table([["Modell", "Leistung", "Format"], ["3030", "6 kW", "3 x 1,5 m"], ["3040", "8 kW", "4 x 2 m"]], colWidths=[30*mm, 30*mm, 35*mm])
tbl.setStyle(TableStyle([("FONTNAME", (0,0), (-1,0), "Brand-Bold"), ("FONTNAME", (0,1), (-1,-1), "Brand"), ("FONTSIZE", (0,0), (-1,-1), 9.5),
                         ("BACKGROUND", (0,0), (-1,0), colors.HexColor("#E6ECF7")), ("GRID", (0,0), (-1,-1), 0.4, colors.HexColor("#9AA7C2"))]))
tw, th = tbl.wrap(0, 0); tbl.drawOn(c, 15*mm, H-175*mm-th+20*mm)
# footer on grey band
c.setFillColor(colors.HexColor("#F2F2F2")); c.rect(0, 0, W, 18*mm, stroke=0, fill=1)
c.setFillColor(colors.HexColor("#555555")); c.setFont("Brand", 8)
c.drawString(15*mm, 8*mm, "Beispiel GmbH \u00b7 Musterstra\u00dfe 1 \u00b7 12345 Musterstadt \u00b7 www.example.com")
c.showPage(); c.save()
