# App Store and Google Play releases (guided, not automated)

In v1 the skill does NOT drive the stores. It still creates the branch and pull request, runs the
checks, and tracks sign-off. You do the store steps; Claude walks you through them. (Over-the-air
JavaScript fixes are automated through `expo-eas.md`.) Full store automation is planned for v2.

There is **no un-release** in either store. If a bad version is live, you stop it spreading (pause or
halt below) and **fix forward** with a new build. If the bug is JavaScript only and you use EAS Update,
an over-the-air update can patch it faster than store review.

## The flow, step by step
1. **Build.** Make a release build (with EAS: `eas build --platform all --profile production`).
2. **Staging = a test track.** Upload the build to **TestFlight** (iOS) and Google Play **Internal testing** (Android) and test it yourself or with a few testers. This is your staging step; the sign-off is recorded on the PR.
3. **Submit for review.**
   - Apple: App Store Connect, your app, the new version, attach the build, **Add for Review** / Submit.
   - Google: Play Console, your app, Release, **Production**, Create new release, add the build, then send for review and roll out.
4. **Roll out gradually (this is the canary).**
   - Apple: when you choose how to release, pick **Release update over 7-day period** (phased release). Apple increases the share of automatic-update users over 7 days. In App Store Connect, open the version and use **Pause Phased Release** to stop it for up to **30 days** (pauses add up to 30 days in total; use **Use Phased Release** to resume, or **Release to All Users** to finish immediately).
   - Google: in the Production release choose a **staged rollout percentage** (for example 5%). Raise it later from Release, Production, **Manage rollout**. If something is wrong, **Halt rollout**.
5. **Watch** crash rates and reviews in the consoles, and widen the rollout only after checking.
6. **If it is bad:** pause (Apple) or halt (Google), then fix forward: new branch, new PR, new build, repeat from step 1. An already-installed bad version stays on the phones that got it until they update.

Notes: phased release only affects people with automatic updates on; anyone can still install the new
version by hand from the store page. Apple's pause limit and Google's halt behaviour are store rules;
check the consoles' wording, since the stores rename buttons from time to time.

## Sources
Apple: https://developer.apple.com/help/app-store-connect/update-your-app/release-a-version-update-in-phases/
Google: https://support.google.com/googleplay/android-developer/answer/6346149
Expo (building and submitting): https://docs.expo.dev/submit/introduction/
Apple and Google pages read on 2026-12-05 (7-day phased release, pause up to 30 days in total, Play staged-rollout percentage that never rises by itself, halt). Button names are the stores' wording on that date and may change.
