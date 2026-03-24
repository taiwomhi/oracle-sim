import requests

URL = "https://gateway.thegraph.com/api/d80d385ebc37f777b0a2342097a4bd77/subgraphs/id/GQFbb95cE6d8mV989mL5figjaGaKCQB3xqYrr1bRyXqF"
Q = """
query {
  __type(name: "User") {
    name
    fields {
      name
      type { kind name ofType { kind name ofType { kind name } } }
    }
  }
}
"""

r = requests.post(URL, json={"query": Q})
print(r.status_code)
print(r.text)
