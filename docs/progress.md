# איפה עצרנו

עודכן: 2026-12-17

## מה הושלם
- הקוד בנוי ונבדק (109 בדיקות עוברות) ונמצא במאגר הפרטי `eliinfo26-sudo/whatsapp-mcp`, בענף `main`.
- מדריך ההקמה: `docs/setup-guide.md`.
- חלק א במדריך (מפתח SSH במחשב Windows): הושלם. המפתח שמור ב-`C:\Users\eliin\.ssh\id_ed25519`.
  המפתח הציבורי, להדבקה ב-Hetzner:
  `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP1W/IVZhv+8BGej8a821qEkIUXpsSp7QGelRDL744kJ`
- נפתח חשבון ב-Hetzner. הועלתה תעודה מזהה לאימות, וממתינים לאישור. אי אפשר ליצור פרויקט לפני האישור.

## הצעד הבא
מדריך, חלק ב, צעדים 5–8:
1. ליצור פרויקט `whatsapp`.
2. להוסיף את המפתח: Security ← SSH keys ← Add SSH key.
3. ליצור שרת `wa`: Ubuntu 24.04, Shared vCPU x86, הדגם הזול ביותר, עם המפתח `my-laptop` מסומן.
4. לשלוח ל-Claude את כתובת ה-IP של השרת.

אחר כך: צעד 10, מפתח קריאה ב-GitHub בשביל השרת, ואז ההתקנה על השרת.
