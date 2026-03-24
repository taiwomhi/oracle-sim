import requests

URL = "https://gateway.thegraph.com/api/d80d385ebc37f777b0a2342097a4bd77/subgraphs/id/GQFbb95cE6d8mV989mL5figjaGaKCQB3xqYrr1bRyXqF"
Q = """
query($first:Int!) {
  users(first:$first, orderBy: borrowedReservesCount, orderDirection: desc) {
    id
    borrowedReservesCount
    reserves(first: 5) {
      id
      currentTotalDebt
      currentATokenBalance
      usageAsCollateralEnabledOnUser
      reserve {
        id
        symbol
        price { priceInEth }
      }
    }
  }
}
"""

r = requests.post(URL, json={"query": Q, "variables": {"first": 3}})
print(r.status_code)
print(r.text[:2000])
