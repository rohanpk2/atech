// Build metadata for the stock images. The AI firmware builder overwrites this
// file inside its isolated workspace with the job's build id, app name,
// version and target device; the checked-in copy keeps the stock values.
#pragma once

#ifndef DEMO_VERSION
#define DEMO_VERSION 1
#endif

#ifndef ATECH_BUILD_ID
#define ATECH_BUILD_ID "stock"
#endif

#ifndef ATECH_APP_NAME
#if DEMO_VERSION == 1
#define ATECH_APP_NAME "blue default"
#else
#define ATECH_APP_NAME "green default"
#endif
#endif

#ifndef ATECH_APP_VERSION
#define ATECH_APP_VERSION DEMO_VERSION
#endif

#ifndef ATECH_TARGET_DEVICE_ID
#define ATECH_TARGET_DEVICE_ID ""
#endif

// Multi-board project membership of a role image (MULTI_BOARD_PROJECTS.md); a stock image has none.
#ifndef ATECH_PROJECT_ID
#define ATECH_PROJECT_ID ""
#endif
#ifndef ATECH_PROJECT_REV
#define ATECH_PROJECT_REV 0
#endif
#ifndef ATECH_PROJECT_ROLE
#define ATECH_PROJECT_ROLE ""
#endif
#ifndef ATECH_PROJECT_KEY
#define ATECH_PROJECT_KEY ""
#endif
#ifndef ATECH_CONTRACT_HASH
#define ATECH_CONTRACT_HASH ""
#endif
#ifndef ATECH_PROJECT_MEMBERS
#define ATECH_PROJECT_MEMBERS 0
#endif
#ifndef ATECH_PROJECT_ROSTER
#define ATECH_PROJECT_ROSTER ""
#endif
#ifndef ATECH_PROJECT_TRANSPORT
#define ATECH_PROJECT_TRANSPORT "espnow"
#endif
