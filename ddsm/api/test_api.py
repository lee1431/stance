"""Standalone DDSM API smoke tests; never touches the legacy DSD database."""
from __future__ import annotations

import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from werkzeug.security import generate_password_hash


class DDSMApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="ddsm-test-")
        os.environ["DDSM_DB_PATH"] = str(Path(cls.temp.name) / "test.sqlite")
        os.environ["DDSM_ORIGIN"] = "https://llsshh.com"
        os.environ["DDSM_ENABLE_LEGACY_AUTH"] = "1"
        os.environ["DDSM_ADMIN_PHONES"] = "01011112222"
        os.environ["DDSM_ADMIN_PASSWORD_HASH"] = generate_password_hash("test-admin", method="scrypt")
        sys.path.insert(0, str(Path(__file__).parent))
        from app import create_app
        cls.client = create_app().test_client()

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def register(self, phone):
        response = self.client.post("/ddsm/api/auth/register", json={
            "phone": phone, "password": "testpass123",
        })
        self.assertEqual(response.status_code, 201, response.get_json())

    def login(self, phone):
        response = self.client.post("/ddsm/api/auth/login", json={
            "phone": phone, "password": "testpass123",
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        return {"Authorization": "Bearer " + response.get_json()["access_token"]}

    def test_recurring_customer_edit_and_location_refresh(self):
        import json
        from unittest.mock import patch
        from app import create_app
        config = {"DDSM_CENTERS_JSON": json.dumps({"edit-a":{"name":"A","invite":"a"*64},
                                                   "edit-b":{"name":"B","invite":"b"*64}}),
                  "DDSM_ADMIN_ACCESS_KEY":"k"*64,"DDSM_ENABLE_LEGACY_AUTH":"0"}
        with patch.dict(os.environ,config):
            client=create_app().test_client()
            base="/ddsm/api/"
            admin={"Authorization":"Bearer a_edit-a_"+"k"*64}
            other={"Authorization":"Bearer a_edit-b_"+"k"*64}
            date="2026-11-26"
            csv="운송장번호,수취인,주소,연락처\n1234567890123,고객A,충주시 문화동,01011112222\n1234567890124,고객B,충주시 문화동,01033334444\n".encode("utf-8-sig")
            self.assertEqual(client.post(base+"admin/import",headers=admin,data={"date":date,"file":(io.BytesIO(csv),"manifest.csv")}).status_code,200)
            def daily():
                return client.get(base+"admin/deliveries",headers=admin,query_string={"date":date}).get_json()
            def recurring():
                return client.get(base+"admin/recurring-recipients",headers=admin).get_json()["recipients"]
            initial=daily()["rows"]
            self.assertEqual(initial[0]["destination_id"],initial[1]["destination_id"])
            for row in initial:
                self.assertEqual(client.post(base+"admin/deliveries/"+str(row["id"])+"/location",
                    headers=admin,json={"address":"충주시 문화동","remember_recipient":True}).status_code,200)
            a=next(r for r in recurring() if r["recipient_name"]=="고객A")
            url=base+"admin/recurring-recipients/"+str(a["id"])+"/update"
            payload={"recipient_name":"고객A 수정","phone":"010-5555-6666","address":"충주시 금봉로 21","lat":36.99,"lng":127.92}
            self.assertEqual(client.post(url,json=payload).status_code,401)
            self.assertEqual(client.post(url,headers=other,json=payload).status_code,404)
            self.assertEqual(client.post(url,headers=admin,json={**payload,"lat":100}).status_code,400)
            result=client.post(url,headers=admin,json=payload)
            self.assertEqual(result.status_code,200,result.get_json())
            saved=next(r for r in recurring() if r["id"]==a["id"])
            self.assertEqual(saved["recipient_name"],"고객A 수정")
            self.assertEqual(saved["phone"],"01055556666")
            self.assertEqual(saved["address"],"충주시 금봉로 21")
            self.assertEqual(saved["lat"],36.99)
            rows=daily()["rows"]
            self.assertEqual(rows[0]["registry_address"],"충주시 금봉로 21")
            self.assertTrue(rows[0]["located"])
            self.assertEqual(rows[1]["registry_address"],"충주시 문화동")
            self.assertFalse(rows[1]["located"])
            self.assertEqual(daily()["located"],1)
            # Name and phone edit alone keeps verified coordinates.
            second={**payload,"phone":"01077778888"}
            second.pop("lat");second.pop("lng")
            self.assertEqual(client.post(url,headers=admin,json=second).status_code,200)
            self.assertEqual(daily()["rows"][0]["lat"],36.99)
            # A different address without a verified pin must not retain the old pin.
            second["address"]="충주시 금봉로 25"
            self.assertEqual(client.post(url,headers=admin,json=second).status_code,200)
            self.assertFalse(daily()["rows"][0]["located"])
            self.assertEqual(daily()["rows"][0]["registry_address"],"충주시 금봉로 25")

    def test_direct_center_admin_login(self):
        import json
        import time
        from unittest.mock import patch
        from app import create_app
        config = {
            "DDSM_CENTERS_JSON": json.dumps({
                "login-a": {"name": "센터 A", "invite": "a"*64,
                            "admin_password_hash": generate_password_hash("test-password-A", method="scrypt")},
                "login-b": {"name": "센터 B", "invite": "b"*64,
                            "admin_password_hash": generate_password_hash("test-password-B", method="scrypt")},
                "login-c": {"name": "센터 C", "invite": "c"*64},
            }),
            "DDSM_ADMIN_ACCESS_KEY": "k"*64,
            "DDSM_ENABLE_LEGACY_AUTH": "0",
        }
        with patch.dict(os.environ, config):
            client = create_app().test_client()
            base = "/ddsm/api/"
            centers = client.get(base+"connection/admin-centers").get_json()
            self.assertEqual(centers["centers"][0], {"id":"login-a","name":"센터 A"})
            self.assertEqual(len(centers["centers"]), 3)
            self.assertEqual(client.get(base+"admin/me").status_code,401)
            def login(cid,pw):
                return client.post(base+"connection/admin-login",json={"center":cid,"password":pw})
            self.assertEqual(login("login-a","test-password-B").status_code,403)
            self.assertEqual(login("login-c","test-password-A").status_code,503)
            response=login("login-a","test-password-A")
            self.assertEqual(response.status_code,200,response.get_json())
            session=response.get_json()
            token=session["token"]
            self.assertTrue(token.startswith("s_login-a_"))
            headers={"Authorization":"Bearer "+token}
            self.assertEqual(client.get(base+"admin/me",headers=headers).status_code,200)
            self.assertEqual(client.post(base+"connection/code",headers=headers,json={"phone":"01012345678"}).get_json()["center"],"login-a")
            self.assertEqual(client.get(base+"admin/me",headers={"Authorization":"Bearer "+token.replace("s_login-a_","s_login-b_",1)}).status_code,401)
            self.assertEqual(client.get(base+"driver/work-day",headers=headers,query_string={"date":"2026-11-26"}).status_code,403)
            self.assertEqual(client.get(base+"connection/centers",headers=headers).status_code,403)
            # The session survives a process restart, but expires and can be revoked.
            restarted=create_app().test_client()
            self.assertEqual(restarted.get(base+"admin/me",headers=headers).status_code,200)
            with patch("app.time.time",return_value=session["expires_at"]+1):
                self.assertEqual(restarted.get(base+"admin/me",headers=headers).status_code,401)
            self.assertEqual(client.post(base+"connection/admin-logout",headers=headers,json={}).status_code,200)
            self.assertEqual(restarted.get(base+"admin/me",headers=headers).status_code,401)
            with patch("app.check_password_hash",return_value=False):
                for _ in range(9):
                    denied=login("login-b","wrong-password")
                self.assertEqual(denied.status_code,429)

    def test_short_center_code(self):
        import json
        import time
        from unittest.mock import patch
        from app import create_app
        config = {
            "DDSM_CENTERS_JSON": json.dumps({
                "code-a": {"name": "충주센터", "invite": "a"*64},
                "code-b": {"name": "다른센터", "invite": "b"*64},
            }),
            "DDSM_ADMIN_ACCESS_KEY": "c"*64,
            "DDSM_ENABLE_LEGACY_AUTH": "0",
        }
        with patch.dict(os.environ, config):
            client = create_app().test_client()
            base = "/ddsm/api/connection/"
            admin = {"Authorization": "Bearer a_code-a_"+"c"*64}
            other = {"Authorization": "Bearer a_code-b_"+"c"*64}
            phone = "01012345678"
            device = "d"*64
            self.assertEqual(client.post(base+"code", json={}).status_code, 401)
            self.assertEqual(client.post(base+"code", headers=admin, json={}).status_code, 400)
            issued = client.post(base+"code", headers=admin, json={"phone":"010-1234-5678"})
            self.assertEqual(issued.status_code, 200, issued.get_json())
            data = issued.get_json()
            code = data["code"]
            self.assertRegex(code, r"^[0-9]{8}$")
            self.assertGreater(data["expires_at"], int(time.time()))
            self.assertEqual(client.post(base+"code", headers=admin, json={"phone":phone}).get_json()["code"], code)
            other_code = client.post(base+"code", headers=other, json={"phone":phone}).get_json()["code"]
            self.assertNotEqual(other_code, code)
            second_phone = "01087654321"
            second_code = client.post(base+"code", headers=admin, json={"phone":second_phone}).get_json()["code"]
            self.assertNotEqual(second_code, code)
            def sign_in(c, p, secret, center="code-a"):
                return client.post(base+"code-login", json={"code":c,"phone":p,"device":secret,"center":center})
            resolved = client.post(base+"code-login", json={"code":code,"phone":phone}).get_json()
            self.assertEqual(resolved, {"ok":True,"center":"code-a","name":"충주센터"})
            self.assertEqual(sign_in(code,phone,device,"code-b").status_code,403)
            self.assertEqual(sign_in(code,second_phone,device).status_code,403)
            self.assertEqual(client.post(base+"code-login",json={"code":code}).status_code,400)
            legacy = client.post(base+"driver",json={"center":"code-a","invite":"a"*64,"device":"f"*64})
            self.assertEqual(legacy.status_code,200)
            self.assertEqual(sign_in(code,phone,"f"*64).status_code,409)
            login = sign_in(code,phone,device)
            self.assertEqual(login.status_code,200,login.get_json())
            self.assertEqual(login.get_json()["phone"],phone)
            driver = {"Authorization":"Bearer "+login.get_json()["token"]}
            self.assertEqual(client.post(base+"code",headers=driver,json={"phone":phone}).status_code,403)
            self.assertEqual(sign_in(second_code,second_phone,device).status_code,409)
            # A second device using the same phone gets the same work and proof.
            second_device = sign_in(code,"010-1234-5678","e"*64)
            self.assertEqual(second_device.status_code,200,second_device.get_json())
            same = {"Authorization":"Bearer "+second_device.get_json()["token"]}
            different = {"Authorization":"Bearer "+sign_in(second_code,second_phone,"a"*64).get_json()["token"]}
            different_center = {"Authorization":"Bearer "+sign_in(other_code,phone,"b"*64,"code-b").get_json()["token"]}
            from PIL import Image
            work_route="/ddsm/api/driver/work-day"
            proof_route="/ddsm/api/driver/delivery-proof"
            day="2026-12-24"
            stop={"id":"phone-stop","waybill":"1234567890123","recipient":"고객","address":"충주시","status":"pending"}
            work=dict(selected=1,rounds=[dict(no=1,stops=[stop])])
            with patch("driver.delivery_today",return_value=day):
                saved=client.put(work_route,headers=driver,json=dict(date=day,revision=0,day=work))
                self.assertEqual(saved.status_code,200,saved.get_json())
                image=io.BytesIO()
                Image.new("RGB",(32,32),"red").save(image,format="JPEG")
                image.seek(0)
                completed=client.post(proof_route,headers=driver,data=dict(date=day,round="1",stop_id="phone-stop",revision="1",photo=(image,"proof.jpg")))
                self.assertEqual(completed.status_code,200,completed.get_json())
            query=dict(date=day,stop_id="phone-stop")
            recovered=client.get(work_route,headers=same,query_string=dict(date=day)).get_json()
            self.assertEqual(recovered["driver_phone"],phone)
            self.assertEqual(recovered["revision"],2)
            self.assertEqual(recovered["day"]["rounds"][0]["stops"][0]["status"],"done")
            self.assertEqual(client.get(proof_route,headers=same,query_string=query).status_code,200)
            for isolated in (different,different_center):
                self.assertEqual(client.get(work_route,headers=isolated,query_string=dict(date=day)).get_json()["revision"],0)
                self.assertEqual(client.get(proof_route,headers=isolated,query_string=query).status_code,404)
            status_route="/ddsm/api/admin/delivery-status"
            status=client.get(status_route,headers=admin,query_string=dict(date=day)).get_json()["rows"]
            self.assertEqual(len(status),1)
            self.assertTrue(status[0]["has_photo"])
            self.assertEqual(status[0]["driver"],phone)
            self.assertEqual(client.get(status_route,headers=other,query_string=dict(date=day)).get_json()["rows"],[])
            self.assertEqual(client.get(status_route,headers=admin,query_string=dict(date="2026-12-23")).get_json()["rows"],[])
            self.assertEqual(client.get(status_route,headers=driver,query_string=dict(date=day)).status_code,403)
            renewed = client.post(base+"code",headers=admin,json={"phone":phone,"renew":True}).get_json()
            self.assertNotEqual(renewed["code"],code)
            self.assertEqual(client.post(base+"code-login",json={"code":code,"phone":phone}).status_code,403)
            with patch("app.time.time", return_value=renewed["expires_at"]+1):
                self.assertEqual(client.post(base+"code-login",json={"code":renewed["code"],"phone":phone}).status_code,403)
            wrong = "00000000" if renewed["code"] != "00000000" else "99999999"
            for _ in range(35):
                result = client.post(base+"code-login",json={"code":wrong,"phone":phone})
            self.assertEqual(result.status_code,429)


    def test_driver_company_ledger(self):
        import json
        from unittest.mock import patch
        from app import create_app
        config = {"DDSM_CENTERS_JSON": json.dumps({"ledger-a":{"name":"A","invite":"a"*64}}),
                  "DDSM_ADMIN_ACCESS_KEY":"k"*64,"DDSM_ENABLE_LEGACY_AUTH":"0"}
        with patch.dict(os.environ,config):
            client = create_app().test_client()
            base = "/ddsm/api/"
            def device(key):
                result = client.post(base+"connection/driver",json={"center":"ledger-a","invite":"a"*64,"device":key*64})
                self.assertEqual(result.status_code,200,result.get_json())
                return {"Authorization":"Bearer "+result.get_json()["token"]}
            a,b=device("x"),device("y")
            url=base+"driver/ledger"
            day="2026-12-01"
            self.assertEqual(client.get(url,query_string={"date":day}).status_code,401)
            created=client.post(url,headers=a,json={"action":"company","name":"업체A"})
            self.assertEqual(created.status_code,200,created.get_json())
            cid=created.get_json()["company_id"]
            charge={"action":"entry","id":"charge-test-0000001","company_id":cid,"date":day,"kind":"charge","amount":5000,"memo":""}
            self.assertEqual(client.post(url,headers=b,json=charge).status_code,404)
            self.assertEqual(client.post(url,headers=a,json={**charge,"amount":True}).status_code,400)
            self.assertEqual(client.post(url,headers=a,json=charge).status_code,200)
            self.assertEqual(client.post(url,headers=a,json=charge).status_code,200)
            self.assertEqual(client.post(url,headers=a,json={**charge,"amount":6000}).status_code,409)
            payment={**charge,"id":"payment-test-000001","kind":"cash","amount":2000}
            self.assertEqual(client.post(url,headers=a,json=payment).status_code,200)
            def view(headers=a):
                return client.get(url,headers=headers,query_string={"date":day,"company":cid}).get_json()
            self.assertEqual(view()["companies"][0]["balance"],3000)
            self.assertEqual(len(view()["entries"]),2)
            self.assertEqual(view(b)["companies"],[])
            self.assertEqual(view(b)["entries"],[])
            void={"action":"void","id":payment["id"],"reason":"입금 오류"}
            self.assertEqual(client.post(url,headers=b,json=void).status_code,404)
            self.assertEqual(client.post(url,headers=a,json=void).status_code,200)
            self.assertEqual(view()["companies"][0]["balance"],5000)
            self.assertTrue(any(e["voided_at"] for e in view()["entries"]))

    def test_ledger_recent_companies_and_calendar(self):
        import json
        from app import create_app
        from driver import ledger_recent_cutoff
        self.assertEqual(ledger_recent_cutoff("2026-05-31"), "2026-02-28")
        self.assertEqual(ledger_recent_cutoff("2024-05-31"), "2024-02-29")
        self.assertEqual(ledger_recent_cutoff("2026-01-15"), "2025-10-15")
        config = {"DDSM_CENTERS_JSON": json.dumps({"ledger-recent":{"name":"A","invite":"a"*64}}),
                  "DDSM_ADMIN_ACCESS_KEY":"k"*64,"DDSM_ENABLE_LEGACY_AUTH":"0"}
        with patch.dict(os.environ,config):
            client = create_app().test_client()
            base = "/ddsm/api/"
            url = base + "driver/ledger"
            def device(key):
                result = client.post(base+"connection/driver",json={"center":"ledger-recent","invite":"a"*64,"device":key*64})
                self.assertEqual(result.status_code,200,result.get_json())
                return {"Authorization":"Bearer "+result.get_json()["token"]}
            a,b = device("x"),device("y")
            def company(name, headers=a):
                r = client.post(url,headers=headers,json={"action":"company","name":name})
                self.assertEqual(r.status_code,200,r.get_json())
                return r.get_json()["company_id"]
            def entry(cid, day, key, headers=a, kind="charge"):
                r = client.post(url,headers=headers,json={"action":"entry","id":key,"company_id":cid,"date":day,"kind":kind,"amount":5000})
                self.assertEqual(r.status_code,200,r.get_json())
            recent,old,empty,voided,future = [company(n) for n in ("recent","old","empty","voided","future")]
            entry(recent,"2026-09-17","recent-entry-00001")
            entry(recent,"2026-12-10","recent-entry-00002",kind="cash")
            entry(old,"2026-09-16","old-entry-00000001")
            entry(voided,"2026-12-12","void-entry-0000001")
            entry(future,"2026-12-17","future-entry-00001")
            self.assertEqual(client.post(url,headers=a,json={"action":"void","id":"void-entry-0000001","reason":"오류"}).status_code,200)
            entry(company("other",b),"2026-12-10","other-entry-000001",headers=b)
            def view(day, cid=None, headers=a):
                return client.get(url,headers=headers,query_string={"date":day,**({"company":cid} if cid else {})}).get_json()
            data = view("2026-12-16")
            by_id = {c["id"]:c for c in data["companies"]}
            self.assertEqual(data["recent_cutoff"],"2026-09-16")
            self.assertEqual(by_id[recent]["recent_count"],2)
            self.assertEqual(by_id[recent]["last_record_date"],"2026-12-10")
            for cid in (old,empty,voided,future):
                self.assertEqual(by_id[cid]["recent_count"],0)
            self.assertEqual(by_id[old]["balance"],5000)
            self.assertIsNone(by_id[voided]["last_record_date"])
            self.assertEqual(data["record_dates"],[{"date":"2026-12-10","count":1},{"date":"2026-12-17","count":1}])
            self.assertEqual(view("2026-12-16",recent)["record_dates"],[{"date":"2026-12-10","count":1}])
            self.assertEqual(view("2026-12-16",old)["record_dates"],[])
            self.assertEqual(view("2026-09-01")["record_dates"],[{"date":"2026-09-16","count":1},{"date":"2026-09-17","count":1}])
            self.assertEqual(view("2026-12-16",headers=b)["record_dates"],[{"date":"2026-12-10","count":1}])
            self.assertEqual(view("2026-12-16",recent,headers=b)["record_dates"],[])

    def test_frequent_cod_companies(self):
        import json
        from app import create_app
        config = {"DDSM_CENTERS_JSON": json.dumps({"frequent-a":{"name":"A","invite":"a"*64}}),
                  "DDSM_ADMIN_ACCESS_KEY":"k"*64,"DDSM_ENABLE_LEGACY_AUTH":"0"}
        with patch.dict(os.environ, config):
            client = create_app().test_client()
            base = "/ddsm/api/"
            url = base+"driver/ledger"
            admin = {"Authorization":"Bearer a_frequent-a_"+"k"*64}
            def device(key):
                r = client.post(base+"connection/driver",json={"center":"frequent-a","invite":"a"*64,"device":key*64})
                self.assertEqual(r.status_code,200,r.get_json())
                return {"Authorization":"Bearer "+r.get_json()["token"]}
            a,b = device("x"),device("y")
            # Same initials only at a close delivery point, plus legal-name normalization.
            for i, day in enumerate(("2026-09-26","2026-11-01","2026-12-01","2026-12-03","2026-12-10")):
                first_name = ["대한정밀산업","대현정밀산업","㈜대한정밀산업","대한정밀산업","대한정밀산업"][i]
                manifest = [(first_name,"충주시 공단로 10","착불",36.99,127.92,"done"),
                            (first_name,"충주시 공단로 10","착불",36.99,127.92,"done"),
                            ("대현정밀산업","충주시 공단로 100","착불",37.01,127.94,"done"),
                            ("선불회사","충주시 공단로 20","선불",36.98,127.92,"done"),
                            ("미확인회사","충주시 공단로 30","",36.97,127.92,"done"),
                            ("미완료회사","충주시 공단로 40","착불",36.96,127.92,"pending"),
                            ("타기사회사","충주시 공단로 50","착불",36.95,127.92,"done")]
                lines = ["운송장번호,수취인,주소,착불여부"]
                stops = []
                for j,(name,addr,cod,lat,lng,status) in enumerate(manifest):
                    waybill = str(1234567890000+i*10+j)
                    lines.append(f"{waybill},{name},{addr},{cod}")
                    stops.append(dict(id=f"stop-{j}",waybill=waybill,recipient=name,address=addr,lat=lat,lng=lng,status=status))
                csv = ("\n".join(lines)+"\n").encode("utf-8-sig")
                r = client.post(base+"admin/import",headers=admin,data={"date":day,"file":(io.BytesIO(csv),"manifest.csv")})
                self.assertEqual(r.status_code,200,r.get_json())
                with patch("driver.delivery_today",return_value=day):
                    for headers, owned in ((a,stops[:-1]),(b,stops[-1:])):
                        r = client.put(base+"driver/work-day",headers=headers,json={"date":day,"revision":0,"day":{"rounds":[{"no":1,"stops":owned}]}})
                        self.assertEqual(r.status_code,200,r.get_json())
            def view(headers,day):
                r = client.get(url,headers=headers,query_string={"date":day})
                self.assertEqual(r.status_code,200,r.get_json())
                return r.get_json()
            data = view(a,"2026-12-26")
            self.assertEqual(data["companies"],[])
            rows = data["frequent_companies"]
            self.assertEqual(len(rows),2)
            self.assertEqual([r["visit_count"] for r in rows],[4,4])
            self.assertEqual({r["address"] for r in rows},{"충주시 공단로 10","충주시 공단로 100"})
            self.assertEqual(len({r["name"] for r in rows}),2)
            site = next(r for r in rows if r["address"].endswith(" 10"))
            self.assertIn("대현정밀산업",site["aliases"])
            self.assertEqual(site["last_visit_date"],"2026-12-10")
            self.assertEqual(view(a,"2026-12-01")["frequent_companies"][0]["visit_count"],3)
            self.assertEqual([r["name"] for r in view(b,"2026-12-26")["frequent_companies"]],["타기사회사"])
            created = client.post(url,headers=b,json={"action":"company","name":"타기사회사"}).get_json()["company_id"]
            self.assertEqual(view(b,"2026-12-26")["frequent_companies"][0]["company_id"],created)
            self.assertEqual(view(a,"2026-12-26")["companies"],[])

    @patch('driver.delivery_today', return_value='2026-11-27')
    def test_center_device_isolation(self, mock_today):
        import json
        os.environ["DDSM_CENTERS_JSON"] = json.dumps({
            "a": {"name": "A", "invite": "a"*64},
            "b": {"name": "B", "invite": "b"*64},
        })
        os.environ["DDSM_ADMIN_ACCESS_KEY"] = "c"*64
        os.environ["DDSM_ENABLE_LEGACY_AUTH"] = "0"
        try:
            from app import create_app
            client = create_app().test_client()
            base = "/ddsm/api/"
            day = "2026-11-26"
            def header(token):
                return {"Authorization": "Bearer "+token}
            self.assertEqual(client.get(base+"connection/centers").status_code, 403)
            self.assertEqual(len(client.get(base+"connection/centers", headers=header("adm_"+"c"*64)).get_json()["centers"]), 2)
            admin_a = header("a_a_"+"c"*64)
            admin_b = header("a_b_"+"c"*64)
            devices = {}
            for cid in ("a","b"):
                response = client.post(base+"connection/driver", json={"center":cid,"invite":cid*64,"device":"d"*64})
                self.assertEqual(response.status_code, 200, response.get_json())
                devices[cid] = header(response.get_json()["token"])
            self.assertEqual(client.get(base+"admin/me", headers=devices["a"]).status_code, 403)
            self.assertEqual(client.get(base+"driver/work-day", query_string={"date":day}).status_code,401)
            body = "운송장번호,수취인,주소,연락처\n1234567890123,정기고객,,01012345678\n".encode("utf-8-sig")
            def upload(date, content):
                return client.post(base+"admin/import",headers=admin_a,data={"date":date,"file":(io.BytesIO(content),"manifest.csv")})
            self.assertEqual(upload(day,body).status_code,200)
            query = {"date":day}
            row=client.get(base+"admin/deliveries",headers=admin_a,query_string=query).get_json()["rows"][0]
            self.assertEqual(client.get(base+"admin/deliveries",headers=admin_b,query_string=query).get_json()["total"],0)
            saved=client.post(base+"admin/deliveries/"+str(row["id"])+"/location",headers=admin_a,json={"address":"충주시 금봉로 21","lat":36.99,"lng":127.92,"remember_recipient":True})
            self.assertEqual(saved.status_code,200,saved.get_json())
            next_day="2026-11-27"
            self.assertEqual(upload(next_day,body).status_code,200)
            query={"date":next_day,"barcode":"1234567890123"}
            found=client.get(base+"driver/waybill",headers=devices["a"],query_string=query)
            self.assertEqual(found.status_code,200,found.get_json())
            self.assertEqual(found.get_json()["address"],"충주시 금봉로 21")
            self.assertEqual(client.get(base+"driver/waybill",headers=devices["b"],query_string=query).status_code,404)
            self.assertEqual(client.get(base+"admin/recurring-recipients",headers=admin_a).get_json()["recipients"][0]["recipient_name"],"정기고객")
            self.assertEqual(client.get(base+"admin/recurring-recipients",headers=admin_b).get_json()["recipients"],[])
        finally:
            os.environ.pop("DDSM_CENTERS_JSON",None)
            os.environ.pop("DDSM_ADMIN_ACCESS_KEY",None)
            os.environ["DDSM_ENABLE_LEGACY_AUTH"]="1"

    @patch('driver.delivery_today', return_value='2026-11-18')
    def test_driver_sync_and_admin_lookup(self, mock_today):
        self.register("01011112222")
        self.register("01033334444")
        headers_a = self.login("01011112222")
        headers_a2 = self.login("01011112222")
        headers_b = self.login("01033334444")
        day = "2026-11-18"

        locked = self.client.get("/ddsm/api/admin/me", headers=headers_a)
        self.assertEqual(locked.status_code, 403)
        unlocked = self.client.post(
            "/ddsm/api/admin/unlock",
            json={"admin_password": "test-admin"},
            headers=headers_a,
        )
        self.assertEqual(unlocked.status_code, 200, unlocked.get_json())

        csv_body = "운송장번호,수취인,주소,물품명\n2139602023214,샘플고객,충주시 샘플로 1,상자\n".encode("utf-8-sig")
        uploaded = self.client.post(
            "/ddsm/api/admin/import",
            data={"date": day, "file": (io.BytesIO(csv_body), "manifest.csv")},
            headers=headers_a,
        )
        self.assertEqual(uploaded.status_code, 200, uploaded.get_json())

        scan = self.client.get(
            "/ddsm/api/driver/waybill",
            query_string={"date": day, "barcode": "2139602023214001"},
            headers=headers_a,
        )
        self.assertEqual(scan.status_code, 200, scan.get_json())
        self.assertEqual(scan.get_json()["master_waybill"], "2139602023214")
        self.assertEqual(scan.get_json()["item_suffix"], "001")

        initial = self.client.get(
            "/ddsm/api/driver/work-day",
            query_string={"date": day},
            headers=headers_a2,
        )
        self.assertEqual(initial.get_json()["revision"], 0)
        work = {"selected": 1, "rounds": [{"no": 1, "stops": [{
            "id": "parcel-a", "waybill": "2139602023214",
            "recipient": "샘플고객", "address": "충주시 샘플로 1",
            "phone": "", "memo": "경비실", "createdAt": "",
            "status": "pending", "scannedItems": ["001"],
        }]}]}
        saved = self.client.put(
            "/ddsm/api/driver/work-day",
            json={"date": day, "revision": 0, "day": work},
            headers=headers_a,
        )
        self.assertEqual(saved.status_code, 200, saved.get_json())
        self.assertEqual(saved.get_json()["revision"], 1)

        same_driver = self.client.get(
            "/ddsm/api/driver/work-day", query_string={"date": day},
            headers=headers_a2,
        )
        self.assertEqual(same_driver.get_json()["day"]["rounds"][0]["stops"][0]["memo"], "경비실")
        stale = self.client.put(
            "/ddsm/api/driver/work-day",
            json={"date": day, "revision": 0, "day": work},
            headers=headers_a2,
        )
        self.assertEqual(stale.status_code, 409)

        other_driver = self.client.get(
            "/ddsm/api/driver/work-day", query_string={"date": day},
            headers=headers_b,
        )
        self.assertEqual(other_driver.get_json()["revision"], 0)
        self.assertEqual(other_driver.get_json()["day"]["rounds"][0]["stops"], [])

        # A delivery without a receipt still completes; an optional receipt is
        # separate evidence, not a replacement for the delivery photo.
        from PIL import Image
        def photo(color):
            out = io.BytesIO()
            Image.new("RGB", (64, 64), color).save(out, format="JPEG")
            out.seek(0)
            return (out, "proof.jpg")
        def complete(stop_id, revision, with_receipt=False):
            form = dict(date=day, round="1", stop_id=stop_id, revision=str(revision), photo=photo("red"))
            if with_receipt:
                form["receipt"] = photo("blue")
            return self.client.post("/ddsm/api/driver/delivery-proof", data=form, headers=headers_a)
        completed = complete("parcel-a", 1)
        self.assertEqual(completed.status_code, 200, completed.get_json())
        self.assertEqual(completed.get_json()["day"]["rounds"][0]["stops"][0]["status"], "done")
        query = dict(date=day, stop_id="parcel-a", kind="receipt")
        self.assertEqual(self.client.get("/ddsm/api/driver/delivery-proof", query_string=query, headers=headers_a).status_code, 404)
        work = completed.get_json()["day"]
        work["rounds"][0]["stops"].append(dict(work["rounds"][0]["stops"][0], id="manual-parcel-b", waybill="2139602023217", status="pending"))
        saved = self.client.put("/ddsm/api/driver/work-day", json=dict(date=day, revision=2, day=work), headers=headers_a)
        self.assertEqual(saved.status_code, 200, saved.get_json())
        # A manually added stop remains in the driver's work day, not the
        # center's imported source, and still supports delivery proof.
        self.assertEqual(saved.get_json()["day"]["rounds"][0]["stops"][1]["id"], "manual-parcel-b")
        missing_source = self.client.get("/ddsm/api/driver/waybill", query_string=dict(date=day, barcode="2139602023217"), headers=headers_a)
        self.assertEqual(missing_source.status_code, 404)
        self.assertEqual(missing_source.get_json()["error"], "해당 날짜 원본 데이터에서 운송장을 찾지 못했습니다.")
        completed = complete("manual-parcel-b", 3, True)
        self.assertEqual(completed.status_code, 200, completed.get_json())
        query["stop_id"] = "manual-parcel-b"
        received = self.client.get("/ddsm/api/driver/delivery-proof", query_string=query, headers=headers_a)
        self.assertEqual(received.status_code, 200)
        self.assertEqual(received.mimetype, "image/jpeg")
        self.assertEqual(self.client.get("/ddsm/api/driver/delivery-proof", query_string=query, headers=headers_b).status_code, 404)
        rows = self.client.get("/ddsm/api/admin/delivery-status", query_string=dict(date=day), headers=headers_a).get_json()["rows"]
        by_stop = {r["stop_id"]: r for r in rows}
        self.assertFalse(by_stop["parcel-a"]["has_receipt"])
        self.assertTrue(by_stop["manual-parcel-b"]["has_receipt"])
        query["user_id"] = by_stop["manual-parcel-b"]["user_id"]
        self.assertEqual(self.client.get("/ddsm/api/admin/delivery-proof", query_string=query, headers=headers_a).status_code, 200)

        # Addressless recurring business: the shared master is created during import,
        # then the driver supplies a location used by the next day's export.
        recurring_day = "2026-11-19"
        mock_today.return_value = recurring_day
        # Yesterday remains readable, but neither scan nor any write is allowed.
        old_query = {"date": day}
        history = self.client.get("/ddsm/api/driver/work-day", query_string=old_query, headers=headers_a)
        self.assertEqual(history.status_code, 200)
        self.assertEqual(history.get_json()["revision"], 4)
        self.assertEqual(self.client.put("/ddsm/api/driver/work-day", json=dict(date=day,revision=4,day=work),headers=headers_a).status_code,403)
        self.assertEqual(self.client.get("/ddsm/api/driver/waybill",query_string=dict(date=day,barcode="2139602023214"),headers=headers_a).status_code,403)
        self.assertEqual(self.client.post("/ddsm/api/driver/destination",json=dict(date=day,waybill="2139602023214",address="충주시"),headers=headers_a).status_code,403)
        self.assertEqual(complete("parcel-a",4).status_code,403)
        self.assertEqual(self.client.get("/ddsm/api/driver/delivery-proof",query_string=dict(date=day,stop_id="manual-parcel-b",kind="receipt"),headers=headers_a).status_code,200)
        self.assertEqual(self.client.put("/ddsm/api/driver/work-day",json=dict(date="2026-11-20",revision=0,day=work),headers=headers_a).status_code,403)
        name_only = "운송장번호,상호명,물품명\n2139602023215,정기배송상점,부품\n".encode("utf-8-sig")
        uploaded = self.client.post(
            "/ddsm/api/admin/import",
            data={"date": recurring_day, "file": (io.BytesIO(name_only), "recurring.csv")},
            headers=headers_a,
        )
        self.assertEqual(uploaded.status_code, 200, uploaded.get_json())
        unlocated = self.client.get(
            "/ddsm/api/admin/deliveries",
            query_string={"date": recurring_day}, headers=headers_a,
        ).get_json()["rows"]
        self.assertEqual(len(unlocated), 1)
        self.assertTrue(unlocated[0]["registered"])
        self.assertEqual(unlocated[0]["address"], "")

        shared_update = self.client.post(
            "/ddsm/api/driver/destination",
            json={"date": recurring_day, "waybill": "2139602023215",
                  "address": "충주시 금봉로 21", "lat": 36.99, "lng": 127.92},
            headers=headers_a2,
        )
        self.assertEqual(shared_update.status_code, 200, shared_update.get_json())
        updated = self.client.get(
            "/ddsm/api/admin/deliveries",
            query_string={"date": recurring_day}, headers=headers_a,
        ).get_json()["rows"]
        self.assertEqual(updated[0]["address"], "충주시 금봉로 21")
        self.assertTrue(updated[0]["located"])

        next_day = "2026-11-20"
        mock_today.return_value = next_day
        later = "운송장번호,상호명,물품명\n2139602023216,정기배송상점,자재\n".encode("utf-8-sig")
        self.client.post(
            "/ddsm/api/admin/import",
            data={"date": next_day, "file": (io.BytesIO(later), "later.csv")},
            headers=headers_a,
        )
        inherited = self.client.get(
            "/ddsm/api/driver/waybill",
            query_string={"date": next_day, "barcode": "2139602023216"},
            headers=headers_b,
        )
        self.assertEqual(inherited.status_code, 200, inherited.get_json())
        self.assertEqual(inherited.get_json()["address"], "충주시 금봉로 21")
        self.assertEqual(inherited.get_json()["lat"], 36.99)


    @patch("driver.delivery_today", return_value="2026-12-22")
    def test_center_payment_settings_and_original_cod(self, _):
        import json
        from admin import original_cod_amount
        cases = [
            ({"착불운임":"5,500원"}, 5500),
            ({"착불금액":"10000.0"}, 10000),
            ({"착불여부":"1","합계":"5000","수량":"2"}, None),
            ({"착불운임":"0"}, None),
            ({"착불운임":"5000","착불유무":"선불"}, None),
            ({"착불운임":"5000","착불운임 (2)":"6000"}, None),
            ({"착불운임":"5,00"}, None),
            ({"착불운임":"10.5"}, None),
            ({"착불운임":"-3000"}, None),
        ]
        for raw, expected in cases:
            self.assertEqual(original_cod_amount(json.dumps(raw)), expected, raw)
        env = {
            "DDSM_CENTERS_JSON":json.dumps({"payment-a":{"name":"A","invite":"a"*64},
                                            "payment-b":{"name":"B","invite":"b"*64}}),
            "DDSM_ADMIN_ACCESS_KEY":"c"*64, "DDSM_ENABLE_LEGACY_AUTH":"0"
        }
        with patch.dict(os.environ, env):
            from app import create_app
            client=create_app().test_client()
            base="/ddsm/api/"
            today="2026-12-22"
            def headers(token):
                return {"Authorization":"Bearer "+token}
            admin_a=headers("a_payment-a_"+"c"*64)
            admin_b=headers("a_payment-b_"+"c"*64)
            def device(center, invite, secret):
                resp=client.post(base+"connection/driver",json={"center":center,"invite":invite*64,"device":secret*64})
                self.assertEqual(resp.status_code, 200, resp.get_json())
                return headers(resp.get_json()["token"])
            driver_a=device("payment-a","a","d")
            driver_a2=device("payment-a","a","e")
            driver_b=device("payment-b","b","f")
            account={"bank":"테스트은행","account":"001-2345-6789-01","holder":"테스트예금주"}
            settings=base+"admin/payment-settings"
            info=base+"driver/payment-info"
            self.assertEqual(client.get(settings,headers=admin_a).get_json()["account"],None)
            self.assertEqual(client.put(settings,headers=driver_a,json=account).status_code,403)
            self.assertEqual(client.put(settings,headers=admin_a,json={**account,"account":"잘못된 계좌"}).status_code,400)
            self.assertEqual(client.put(settings,headers=admin_a,json=account).get_json()["account"],account)
            self.assertEqual(client.get(settings,headers=admin_a).get_json()["account"],account)
            self.assertIsNone(client.get(settings,headers=admin_b).get_json()["account"])
            from admin import SMS_DEFAULT_TEMPLATES
            templates_url=base+"admin/sms-templates"
            templates_a={"delivery":"A센터에서 배송 완료했습니다.\n감사합니다.",
                         "payment":"A센터 배송 완료\n착불 {착불금액}원\n{은행명} {계좌번호}\n{예금주}"}
            templates_b={"delivery":"B센터 배송 완료 안내",
                         "payment":"B센터 착불 요청: {착불금액}원 / {은행명} / {계좌번호} / {예금주}"}
            self.assertEqual(client.get(templates_url,headers=admin_a).get_json()["templates"],SMS_DEFAULT_TEMPLATES)
            self.assertEqual(client.get(templates_url,headers=driver_a).status_code,403)
            self.assertEqual(client.put(templates_url,headers=driver_a,json=templates_a).status_code,403)
            self.assertEqual(client.put(templates_url,headers=admin_a,json={**templates_a,"payment":"누락된 자동입력"}).status_code,400)
            self.assertEqual(client.put(templates_url,headers=admin_a,json={**templates_a,"payment":templates_a["payment"]+" {잘못된항목}"}).status_code,400)
            self.assertEqual(client.put(templates_url,headers=admin_a,json={**templates_a,"delivery":"a"*2001}).status_code,400)
            self.assertEqual(client.put(templates_url,headers=admin_a,json=templates_a).get_json()["templates"],templates_a)
            self.assertEqual(client.get(templates_url,headers=admin_a).get_json()["templates"],templates_a)
            self.assertEqual(client.get(templates_url,headers=admin_b).get_json()["templates"],SMS_DEFAULT_TEMPLATES)
            self.assertEqual(client.put(templates_url,headers=admin_b,json=templates_b).get_json()["templates"],templates_b)
            self.assertEqual(client.get(templates_url,headers=admin_a).get_json()["templates"],templates_a)

            body=("운송장번호,수취인,주소,착불운임,수화주 전화번호\n"
                  '1234567890123,테스트고객,테스트주소,"5,500",050-12345-6789\n'
                  "1234567890124,테스트고객,테스트주소,0,01012345678\n"
                  "1234567890125,테스트고객,테스트주소,4000,01012345678\n"
                  "1234567890125,테스트고객,테스트주소,4000,01012345678\n").encode("utf-8-sig")
            uploaded=client.post(base+"admin/import",headers=admin_a,data={"date":today,"file":(io.BytesIO(body),"manifest.csv")})
            self.assertEqual(uploaded.status_code,200,uploaded.get_json())
            stops=[{"id":f"stop{i}","waybill":f"123456789012{i}","recipient":"테스트고객","status":"done"}
                   for i in (3,4,5,6)]
            stops.append({"id":"pending","waybill":"1234567890127","recipient":"테스트고객","status":"pending"})
            def save_day(header):
                response=client.put(base+"driver/work-day",headers=header,
                                    json={"date":today,"revision":0,"day":{"selected":1,"rounds":[{"no":1,"stops":stops}]}})
                self.assertEqual(response.status_code,200,response.get_json())
            save_day(driver_a)
            def query(header,stop_id):
                return client.get(info,headers=header,query_string={"date":today,"stop_id":stop_id})
            self.assertEqual(query(driver_a,"stop3").get_json(),{"ok":True,"account":account,"cod_amount":5500,"recipient_phone":"050-12345-6789","templates":templates_a})
            for stop_id in ("stop4","stop5","stop6"):
                self.assertIsNone(query(driver_a,stop_id).get_json()["cod_amount"])
            self.assertEqual(query(driver_a,"stop4").get_json()["recipient_phone"],"01012345678")
            self.assertEqual(query(driver_a,"stop5").get_json()["recipient_phone"],"")
            self.assertEqual(query(driver_a,"stop6").get_json()["recipient_phone"],"")
            self.assertEqual(query(driver_a,"pending").status_code,404)
            self.assertEqual(query(driver_a2,"stop3").status_code,404)
            save_day(driver_a2)
            self.assertEqual(query(driver_a2,"stop3").get_json()["account"],account)
            self.assertEqual(query(driver_a2,"stop3").get_json()["templates"],templates_a)
            save_day(driver_b)
            self.assertEqual(query(driver_b,"stop3").get_json(),{"ok":True,"account":None,"cod_amount":None,"recipient_phone":"","templates":templates_b})
            self.assertEqual(query(admin_a,"stop3").status_code,403)

    def test_center_original_upload_archive(self):
        import json
        import sqlite3
        from app import create_app
        from openpyxl import Workbook

        with tempfile.TemporaryDirectory(prefix="ddsm-originals-") as folder:
            db_path = Path(folder) / "archive.sqlite"
            config = {
                "DDSM_DB_PATH": str(db_path),
                "DDSM_CENTERS_JSON": json.dumps({
                    "archive-a": {"name": "A", "invite": "a"*64,
                                  "admin_password_hash": generate_password_hash("archive-test", method="scrypt")},
                    "archive-b": {"name": "B", "invite": "b"*64},
                }),
                "DDSM_ADMIN_ACCESS_KEY": "k"*64,
                "DDSM_ENABLE_LEGACY_AUTH": "0",
            }
            with patch.dict(os.environ, config):
                create_app()
                # Simulate an existing center DB whose import batches predate file retention.
                with sqlite3.connect(str(Path(folder) / "archive.sqlite.centers" / "archive-a.sqlite")) as db:
                    db.execute("DROP TABLE import_originals")
                    old_id = db.execute(
                        "INSERT INTO import_batches(delivery_date,filename,total_rows,uploaded_by) VALUES (?,?,?,?)",
                        ("2026-12-25", "old.xls", 1, 1)
                    ).lastrowid
                client = create_app().test_client()
                base = "/ddsm/api/"
                login = client.post(base+"connection/admin-login", json={"center":"archive-a", "password":"archive-test"})
                self.assertEqual(login.status_code, 200)
                admin = {"Authorization":"Bearer "+login.get_json()["token"]}
                other = {"Authorization":"Bearer a_archive-b_"+"k"*64}
                device = client.post(base+"connection/driver", json={"center":"archive-a","invite":"a"*64,"device":"d"*64})
                self.assertEqual(device.status_code,200)
                driver = {"Authorization":"Bearer "+device.get_json()["token"]}
                day = "2026-12-25"
                name = "배달25.xlsx"
                def workbook(phone):
                    wb = Workbook()
                    ws = wb.active
                    ws.append(["운송장번호", "수취인", "주소", "수화주 전화", "수화주 전화"])
                    ws.append(["1234567890123", "테스트", "테스트주소", "", phone])
                    wb.create_sheet("숨김").sheet_state = "hidden"
                    out = io.BytesIO()
                    wb.save(out)
                    wb.close()
                    return out.getvalue()
                first = workbook("01011112222")
                second = workbook("01033334444")
                def upload(data):
                    return client.post(base+"admin/import", headers=admin,
                                       data={"date":day, "file":(io.BytesIO(data),name)})
                ids = []
                for raw in (first, second):
                    result = upload(raw)
                    self.assertEqual(result.status_code,200,result.get_json())
                    self.assertTrue(result.get_json()["original_saved"])
                    ids.append(result.get_json()["import_id"])
                self.assertNotEqual(ids[0],ids[1])
                self.assertEqual(upload(b"invalid XLSX").status_code,400)
                def history(headers, date=day):
                    return client.get(base+"admin/deliveries",headers=headers,query_string={"date":date}).get_json()
                info = history(admin)
                self.assertEqual(info["total"],1)
                self.assertEqual(info["rows"][0]["recipient_phone"],"01033334444")
                self.assertEqual([item["id"] for item in info["imports"]], [ids[1],ids[0],old_id])
                self.assertEqual([item["has_original"] for item in info["imports"]], [True,True,False])
                self.assertEqual([item["size_bytes"] for item in info["imports"]], [len(second),len(first),None])
                self.assertEqual(history(other)["imports"],[])
                self.assertEqual(history(admin,"2026-12-24")["imports"],[])
                self.assertEqual(client.get(base+"admin/deliveries",headers=driver,query_string={"date":day}).status_code,403)
                def download(batch, headers=None):
                    return client.get(base+f"admin/imports/{batch}/download",headers=headers or {})
                for ident, raw in zip(ids, (first, second)):
                    result = download(ident,admin)
                    self.assertEqual(result.status_code,200)
                    self.assertEqual(result.data,raw)
                    self.assertIn("attachment", result.headers["Content-Disposition"])
                    self.assertIn("filename*=UTF-8",result.headers["Content-Disposition"])
                    self.assertIn("no-store", result.headers["Cache-Control"])
                    self.assertEqual(download(ident).status_code,401)
                    self.assertEqual(download(ident,driver).status_code,403)
                    self.assertEqual(download(ident,other).status_code,404)
                self.assertEqual(download(old_id,admin).status_code,404)
                client = create_app().test_client()
                self.assertEqual(download(ids[0],admin).data,first)

    def test_import_recipient_phone_precedence_and_second_number(self):
        from admin import parse_grid
        rows = parse_grid("연락처", iter([
            ["운송장번호","수취인","주소","발화주 연락처","전화번호","수화주 전화1","수화주 안심번호"],
            ["1234567890123","고객A","배송지A","01011112222","01033334444","","050-12345-6789"],
            ["1234567890124","고객B","배송지B","01011112222","01033334444","01055556666","050-12345-6789"],
            ["1234567890125","고객C","배송지C","01011112222","01033334444","",""],
        ]))
        self.assertEqual([r["standard"]["phone"] for r in rows], ["050-12345-6789","01055556666",""])
        no_receiver = parse_grid("발송인만", iter([
            ["운송장번호","수취인","주소","발화주 연락처"],
            ["1234567890123","고객","배송지","01011112222"],
        ]))
        self.assertEqual(no_receiver[0]["raw"]["연락처"], "")

    def test_import_keeps_only_four_customer_fields_and_two_address_variants(self):
        from admin import parse_grid
        fixed = [
            "일자", "발송지", "운송장번호", "발화주", "수화주",
            "품명", "포장", "상품", "수량", "상태", "현불운임",
            "착불운임", "출고제비용", "합계", "특기사항",
            "수화주 지번주소", "수화주 도로명주소",
        ]
        headers = ["번호", *fixed, "수화주 연락처", "발송인 전화번호"]
        def record(waybill, road, lot, amount):
            data = {
                "운송장번호": waybill, "발화주": "보내는 사람", "수화주": "받는 사람",
                "수화주 도로명주소": road, "수화주 지번주소": lot,
                "착불운임": amount, "품명": "비공개 상품명",
                "수화주 연락처": "01098765432", "발송인 전화번호": "01012341234",
            }
            return [data.get(label, "") for label in headers]
        rows = parse_grid("수화주 주소", iter([
            headers,
            record("2139602023214", "충주시 도로명로 10", "충주시 지번동 12", "2500"),
            record("2139602023215", "", "충주시 지번동 13", "0"),
        ]))
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["standard"]["waybill"], "2139602023214")
        self.assertEqual(rows[0]["raw"], {
            "수취인명": "받는 사람", "주소": "충주시 도로명로 10",
            "착불유무": "착불", "연락처": "01098765432",
        })
        self.assertEqual(rows[1]["raw"]["주소"], "충주시 지번동 13")
        self.assertEqual(rows[1]["raw"]["착불유무"], "선불")
        customer_fields = [row["raw"] for row in rows]
        self.assertNotIn("비공개 상품명", str(customer_fields))
        self.assertNotIn("01012341234", str(customer_fields))
        # Admin delivery details intentionally retain the original spreadsheet fields.
        self.assertEqual(rows[0]["source_raw"]["품명"], "비공개 상품명")
        self.assertEqual(rows[0]["source_raw"]["발송인 전화번호"], "01012341234")


if __name__ == "__main__":
    unittest.main()
