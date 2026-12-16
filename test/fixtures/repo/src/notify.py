import requests

def notify(msg):
    url = "https://prod-32.japaneast.logic.azure.com:443/workflows/20e894ffc8c848479ddf0638b38bdd98/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers&sv=1.0&sig=AbCdEfGhIjKlMnOp-QrStUv"
    requests.post(url, json={"text": msg})
