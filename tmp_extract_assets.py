import re, requests
h = requests.get('https://web-sigma-six-4nvpl7t7ea.vercel.app/').text
print(re.findall(r"assets/index-[^\"']+", h)[:20])
