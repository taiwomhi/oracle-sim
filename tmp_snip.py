from pathlib import Path
p=Path(r'C:\\Users\\hp\\.openclaw\\workspace\\oracle-sim\\apps\\web\\src\\App.tsx')
s=p.read_text(encoding='utf-8')
i=s.find('Mini checker preview')
j=s.find('/* SECTION 2 */')
print('i',i,'j',j)
print(s[i-120:i+2200])
