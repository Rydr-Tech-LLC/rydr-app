(() => {
  const target = Date.parse("2027-01-11T09:00:00-05:00");
  const clock = document.querySelector(".clock");
  function tick() {
    const seconds = Math.floor((target - Date.now()) / 1000);
    if (seconds <= 0) {
      document.querySelector(".pitch h1").innerHTML = "Atlanta, your<br>new ride <em>is here.</em>";
      document.querySelector(".launch-time").textContent = "Atlanta Live Beta is open";
      return;
    }
    clock.innerHTML = [Math.floor(seconds/86400), Math.floor(seconds/3600)%24, Math.floor(seconds/60)%60, seconds%60]
      .map((n,i)=>`<b>${String(n).padStart(2,"0")}<span>${["Days","Hrs","Min","Sec"][i]}</span></b>`).join("");
    setTimeout(tick,1000);
  }
  tick();

})();
